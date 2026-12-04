import { MODEL, ROUTE, type Endpoint, type Pool } from './config.ts'
import { Gateway, GatewayError, progressBudget, modelIdFrom, usageFrom, type WireCall, type WireMessage } from './gateway.ts'
import { fromHarness } from './host-sdk.ts'

const { LlmAdapter, LlmError, resolveRetryPolicy } = await fromHarness('@deepseek-ai/dsh-llm')

export function harnessMessages(messages: readonly any[], system?: string): WireMessage[] {
  const result: WireMessage[] = system ? [{ role: 'system', content: system }] : []
  for (const message of messages) {
    const blocks = Array.isArray(message.content) ? message.content : []
    const text = blocks.filter((block: any) => block.type === 'text').map((block: any) => block.text).join('\n')
    if (message.role === 'assistant') {
      const calls: WireCall[] = blocks.filter((block: any) => block.type === 'tool-call').map((block: any) => ({
        id: block.id, type: 'function', function: {
          name: block.name, arguments: typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments),
        },
      }))
      const reasoning = blocks.filter((block: any) => block.type === 'reasoning')
        .map((block: any) => block.text).join('\n')
      result.push({ role: 'assistant', content: text || null, ...(calls.length ? { tool_calls: calls } : {}),
        ...(reasoning ? { reasoning_content: reasoning } : {}) })
    } else if (message.role === 'tool') {
      result.push({ role: 'tool', content: text, tool_call_id: message.toolCallId })
    } else if (text) {
      result.push({ role: message.role === 'system' ? 'system' : 'user', content: text })
    }
  }
  return result
}

export class LeadRoute extends LlmAdapter {
  constructor(private readonly pool: () => Pool | undefined, private readonly gateway: Gateway,
    private readonly onRateLimit: (endpoint: Endpoint, retryAfter?: number) => void = () => {}) { super() }

  providerInfo() { return { id: ROUTE, name: 'LMO' } }
  providerRetryPolicy() {
    return resolveRetryPolicy({ mode: 'normal', maxRetries: 2,
      retryableCodes: ['UPSTREAM', 'RATE_LIMIT', 'TIMEOUT', 'TRANSPORT'] }, 'LMO')
  }
  async listModels() { return this.pool() ? [{ provider: ROUTE, id: MODEL, name: 'LMO', inputModalities: ['text'] }] : [] }
  async resolveModel(provider: string, model: string) {
    return this.describe(provider, model, this.pool())
  }
  private describe(provider: string, model: string, pool?: Pool) {
    if (!pool || provider !== ROUTE || model !== MODEL) throw new LlmError('Configure LMO in Models settings first', 'INVALID_CONFIG')
    return { provider, id: model, name: 'LMO', context: { contextWindow: pool.primary.contextWindow },
      defaultMaxTokens: Math.min(pool.primaryMaxTokens, pool.primary.contextWindow), inputModalities: ['text'] }
  }
  async prepareCall(provider: string, model: string) {
    const pool = this.pool()
    return { model: this.describe(provider, model, pool), stream: (options: any) => this.send(pool!, options) }
  }
  stream(options: any) {
    const pool = this.pool()
    this.describe(options.provider, options.model, pool)
    return this.send(pool!, options)
  }

  private async *send(pool: Pool, options: any) {
    const endpoint = pool.endpoints.find(entry => entry.id === pool.primary.endpoint)!
    const messages = harnessMessages(options.messages, options.system)
    const tools = options.tools?.map((entry: any) => ({ type: 'function', function: {
      name: entry.name, description: entry.description, parameters: entry.parameters,
    } }))
    const payload = {
      model: pool.primary.id, messages,
      max_tokens: Math.min(options.maxTokens ?? pool.primaryMaxTokens, pool.primaryMaxTokens, pool.primary.contextWindow),
      ...(tools?.length ? { tools } : {}), ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
      ...(options.stop?.length ? { stop: options.stop } : {}),
    }
    const budget = progressBudget(options.signal)
    let stop = 'stop'
    let usage
    let responseModel = pool.primary.id
    let nextIndex = 0
    const blocks = new Map<string, { index: number; type: string; text: string; id?: string; name?: string }>()
    try {
      for await (const packet of this.gateway.stream(endpoint, payload, budget.signal)) {
        budget.progress()
        responseModel = modelIdFrom(packet.model) ?? responseModel
        usage = usageFrom(packet.usage) ?? usage
        const choice = packet.choices?.[0]
        if (!choice) continue
        if (choice.finish_reason) stop = choice.finish_reason
        const delta = choice.delta ?? {}
        for (const [kind, text] of [['reasoning', delta.reasoning_content ?? delta.reasoning], ['text', delta.content]]) {
          if (typeof text !== 'string' || !text) continue
          let block = blocks.get(kind)
          if (!block) {
            block = { index: nextIndex++, type: kind, text: '' }
            blocks.set(kind, block)
            yield { type: 'block-start', index: block.index, blockType: kind }
          }
          block.text += text
          yield { type: kind === 'text' ? 'text-delta' : 'reasoning-delta', index: block.index, text }
        }
        for (const call of delta.tool_calls ?? []) {
          const key = `tool-${call.index}`
          let block = blocks.get(key)
          if (!block) {
            if (typeof call.id !== 'string') throw new GatewayError('BAD_OUTPUT')
            block = { index: nextIndex++, type: 'tool-call', id: call.id, text: '' }
            blocks.set(key, block)
            yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
          }
          const args = call.function?.arguments ?? ''
          block.name = call.function?.name ?? block.name
          block.text += args
          yield { type: 'tool-call-delta', index: block.index, id: block.id, argumentsDelta: args,
            ...(call.function?.name === undefined ? {} : { name: call.function.name }) }
        }
      }
      for (const block of blocks.values()) {
        if (block.type === 'tool-call' && !block.name) throw new GatewayError('BAD_OUTPUT')
        yield { type: 'block-end', index: block.index, block: block.type === 'tool-call'
          ? { type: block.type, id: block.id, name: block.name, arguments: block.text || '{}' }
          : { type: block.type, text: block.text } }
      }
      if (usage) yield { type: 'usage', usage }
      yield { type: 'finish', reason: { kind: stop === 'tool_calls' ? 'tool-calls' : stop === 'length' ? 'max-tokens' : 'stop' },
        replayState: { response: { responseModel } } }
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason
      if (pool.adaptive && error instanceof GatewayError && error.code === 'RATE_LIMIT') {
        this.onRateLimit(endpoint, error.retryAfter)
      }
      const cause = budget.timedOut() ? 'TIMEOUT' : error instanceof GatewayError ? error.code : 'TRANSPORT'
      const reasoningOnly = blocks.size === 1 && blocks.has('reasoning')
      const retryable = cause === 'TRANSPORT' || cause === 'TIMEOUT' || cause === 'UPSTREAM' || cause === 'RATE_LIMIT'
      if (blocks.size && (!reasoningOnly || !retryable)) {
        throw new LlmError(`LMO primary stream stopped after output began (${cause})`, 'LMO_STREAM_INTERRUPTED')
      }
      if (reasoningOnly) {
        // This attempt has no answer or actionable tool call. Harness can discard it and retry the step.
        if (usage) yield { type: 'usage', usage }
        throw new LlmError(`LMO primary stream stopped during reasoning (${cause})`, cause, {
          ...(error instanceof GatewayError && error.status ? { status: error.status } : {}),
          ...(error instanceof GatewayError && error.retryAfter ? { providerRetryAfterMs: error.retryAfter } : {}),
        })
      }
      if (budget.timedOut()) throw new LlmError('LMO primary stream timed out before output began', cause)
      if (error instanceof GatewayError) {
        throw new LlmError('LMO primary model: ' + error.message, error.code, {
          ...(error.status ? { status: error.status } : {}), ...(error.retryAfter ? { providerRetryAfterMs: error.retryAfter } : {}),
        })
      }
      throw new LlmError('LMO primary stream could not be read', 'TRANSPORT')
    } finally {
      budget.close()
    }
  }
}
