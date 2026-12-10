import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { Gateway } from '../src/gateway.ts'
import { parsePool, PROTOCOL } from '../src/config.ts'
import { ModelActivity } from '../src/model-activity.ts'
import type { TurnTrace } from '../src/turn-history.ts'

// The host SDK is supplied by Harness, so provide its small adapter contract for this test.
const sdk = 'data:text/javascript,' + encodeURIComponent(`
  export class LlmAdapter {}
  export class LlmError extends Error {
    constructor(message, code) { super(message); this.code = code }
  }
  export const resolveRetryPolicy = value => value
`)
const loader = registerHooks({
  resolve(specifier, context, next) {
    return specifier === '@deepseek-ai/dsh-llm'
      ? { url: sdk, shortCircuit: true } : next(specifier, context)
  },
})
const { LeadRoute } = await import('../src/model-route.ts')
loader.deregister()

const pool = parsePool({
  endpoints: [{ id: 'local', name: 'Local', baseURL: 'http://localhost/v1', protocol: PROTOCOL }],
  primary: { id: 'lead', endpoint: 'local' }, workers: [{ id: 'worker', endpoint: 'local' }], autoRoute: false,
})
const packet = (delta: object, finish?: string) => 'data: ' + JSON.stringify({
  model: 'actual-lead', choices: [{ delta, ...(finish ? { finish_reason: finish } : {}) }],
}) + '\n\n'
const done = packet({}, 'stop') + 'data: [DONE]\n\n'

function fixture(responses: string[], collected = true, controller = new AbortController()) {
  const bodies: any[] = []
  const gateway = new Gateway(async () => 'test', async (_url, options) => {
    bodies.push(JSON.parse(String(options?.body)))
    return new Response(responses[bodies.length - 1] ?? '', { headers: { 'content-type': 'text/event-stream' } })
  })
  const trace: TurnTrace = { session: 'session', turn: 1, signal: controller.signal,
    include: new Set(), startedAt: Date.now(), attempts: [], collected }
  const activity = new ModelActivity()
  activity.startTurn(trace.session, trace.turn)
  const tasks = { primaryRateLimit() {}, dispatch() { throw new Error('Evidence must not run again') } } as any
  const route = new LeadRoute(() => pool, gateway, tasks, () => trace, undefined, activity)
  const stream = route.stream({ provider: 'lmo', model: 'lmo', sessionId: trace.session, signal: controller.signal,
    tools: [{ name: 'lmo_dispatch', parameters: {} }],
    messages: [{ role: 'tool', toolCallId: 'evidence-completed',
      content: [{ type: 'text', text: '{"tasks":[{"status":"succeeded","output":"existing evidence"}]}' }] }] })
  return { bodies, trace, activity, stream, controller }
}

test('resumes a truncated final answer using existing evidence and no tools', async () => {
  const usagePacket = 'data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 3 } }) + '\n\n'
  const run = fixture([packet({ content: 'A complete. B par' }) + usagePacket,
    packet({ content: 'tial completed. C complete.' }) + usagePacket + done])
  const chunks: any[] = []
  for await (const chunk of run.stream) chunks.push(chunk)
  assert.equal(run.bodies.length, 2)
  assert.equal(run.bodies[1].tools, undefined)
  assert.equal(run.bodies[1].tool_choice, 'none')
  assert.deepEqual(run.bodies[1].messages[0], run.bodies[0].messages[0])
  assert.ok(run.bodies[1].messages.some((row: any) => row.role === 'assistant' && row.content === 'A complete. B par'))
  assert.match(run.bodies[1].messages.at(-1).content, /Do not call tools/)
  assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''),
    'A complete. B partial completed. C complete.')
  const starts = chunks.filter(c => c.type === 'block-start').map(c => c.index)
  assert.equal(new Set(starts).size, starts.length)
  assert.equal(chunks.filter(c => c.type === 'finish').length, 1)
  assert.equal(chunks.find(c => c.type === 'usage').usage.inputTokens, 20)
  assert.equal(chunks.find(c => c.type === 'usage').usage.outputTokens, 6)
  assert.deepEqual(run.trace.attempts.map(a => [a.phase, a.error]),
    [['after-collect', 'TRANSPORT'], ['final-resume', undefined]])
  assert.equal(run.activity.finishTurn('session', 1)[0].count, 2)
  assert.equal(run.trace.attempts[0].failureDetail, 'STREAM_ENDED_WITHOUT_TERMINAL')
})

test('a second truncated answer stops after one continuation', async () => {
  const run = fixture([packet({ content: 'First part.' }), packet({ content: 'Second part.' })])
  await assert.rejects(async () => { for await (const _ of run.stream) {} }, { code: 'LMO_STREAM_INTERRUPTED' })
  assert.equal(run.bodies.length, 2)
})

test('cancellation never starts an answer continuation', async () => {
  const run = fixture([packet({ content: 'Partial.' })])
  await run.stream.next()
  run.controller.abort(new Error('User cancelled'))
  await assert.rejects(async () => { for await (const _ of run.stream) {} }, /User cancelled/)
  assert.equal(run.bodies.length, 1)
})

test('a partial tool call is never continued or replayed', async () => {
  const run = fixture([packet({ tool_calls: [{ index: 0, id: 'call', function: {
    name: 'lmo_dispatch', arguments: '{' } }] })])
  await assert.rejects(async () => { for await (const _ of run.stream) {} }, { code: 'LMO_STREAM_INTERRUPTED' })
  assert.equal(run.bodies.length, 1)
})

test('answers before collecting results keep their existing interruption behavior', async () => {
  const run = fixture([packet({ content: 'Partial.' })], false)
  await assert.rejects(async () => { for await (const _ of run.stream) {} }, { code: 'LMO_STREAM_INTERRUPTED' })
  assert.equal(run.bodies.length, 1)
})

test('a continuation that fails before text cannot trigger a full-step retry', async () => {
  const run = fixture([packet({ content: 'First part.' }), ''])
  await assert.rejects(async () => { for await (const _ of run.stream) {} }, { code: 'LMO_STREAM_INTERRUPTED' })
  assert.equal(run.bodies.length, 2)
})

test('a socket failure before a terminal packet is identified for recovery', async () => {
  const gateway = new Gateway(async () => 'test', async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from(packet({ content: 'Partial.' }))) },
    pull(controller) { controller.error(new Error('socket closed')) },
  })))
  await assert.rejects(async () => {
    for await (const _ of gateway.stream(pool.endpoints[0], {}, new AbortController().signal)) {}
  }, { code: 'TRANSPORT', detail: 'STREAM_READ_FAILED' })
})

test('a socket failure after a finish reason keeps the completed answer', async () => {
  const gateway = new Gateway(async () => 'test', async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from(packet({ content: 'Complete.' }, 'stop'))) },
    pull(controller) { controller.error(new Error('socket closed after finish')) },
  })))
  const packets = []
  for await (const value of gateway.stream(pool.endpoints[0], {}, new AbortController().signal)) packets.push(value)
  assert.equal(packets[0].choices[0].finish_reason, 'stop')
})
