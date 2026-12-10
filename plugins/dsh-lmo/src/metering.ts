import { Gateway, usageFrom } from './gateway.ts'
import type { Endpoint, Model } from './config.ts'
import type { ModelActivity } from './model-activity.ts'

type Complete = Gateway['complete']
type Response = Awaited<ReturnType<Complete>>
type MeteredOptions = Pick<NonNullable<Parameters<Complete>[4]>, 'tools' | 'maxTokens' | 'onProgress'>
export type WorkerCompletion = (sessionId: string, endpoint: Endpoint, model: Model,
  messages: Parameters<Complete>[2], signal: AbortSignal, options: MeteredOptions) => Promise<Response>

export function meterWorkerCalls(ctx: any, gateway: Gateway, activity?: ModelActivity): WorkerCompletion {
  return async (sessionId, endpoint, model, messages, signal, options) => {
    let result: Response | undefined
    // Run the auxiliary request under the same Host hook used by LlmRuntime.
    // Its chunks stay out of the lead assistant's transcript.
    const stream = ctx.waterfall(ctx.llm, 'llm/stream', {
      provider: endpoint.provider ?? `lmo-${endpoint.id}`, model: model.id, messages: [],
      sessionId, signal, purpose: 'lmo-worker', maxTokens: options.maxTokens,
    }, async function* () {
      let usage: ReturnType<typeof usageFrom>
      const running = activity?.begin(sessionId, 'worker', model.id)
      try {
        result = await gateway.complete(endpoint, model.id, messages, signal, {
          ...options, thinking: false, onUsage: value => { usage = usageFrom(value) }, onPacket: running?.observe,
          onDispatch: running?.dispatched,
        })
      } finally {
        running?.end()
        if (usage) yield { type: 'usage', usage }
      }
      yield { type: 'finish', reason: { kind: 'stop' },
        replayState: { response: { responseModel: result.responseModel ?? model.id } } }
    })
    for await (const _chunk of stream) { /* Consume metering without reassembling a second worker reply. */ }
    if (!result) throw new Error('LMO_WORKER_RESPONSE_MISSING')
    return result
  }
}
