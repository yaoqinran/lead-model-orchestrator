import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { parsePool, PROTOCOL } from '../src/config.ts'
import { directFits, directInput as routeDirect, standaloneText, streamDirect } from '../src/direct-route.ts'
import { Gateway, GatewayError } from '../src/gateway.ts'
import { Tasks } from '../src/tasks.ts'
import { TurnHistory, type ModelAttempt, type TurnTrace } from '../src/turn-history.ts'
import { summarize } from '../bench/concurrent.mjs'

const endpoint = { id: 'local', name: 'Local', baseURL: 'http://localhost/v1', protocol: PROTOCOL }
const lead = { id: 'deepseek', endpoint: 'local' }
const qwen = { id: 'qwen-a', endpoint: 'local' }
const policy = parsePool({ endpoints: [endpoint], primary: lead, workers: [qwen, { ...qwen, id: 'qwen-b' }], parallel: 2 })
const msg = (text: string) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
const directInput = (messages: readonly unknown[]) => routeDirect(standaloneText(messages))

test('only admits an explicit, self-contained text transformation', () => {
  assert.equal(policy.autoRoute, true)
  assert.equal(parsePool({ ...policy, autoRoute: false }).autoRoute, false)
  const prompt = '请提取以下文字中的姓名：张琳（采购）'
  assert.equal(directInput([msg(prompt)]), prompt)
  assert.equal(directInput([msg('Rewrite the following text: Need this by Friday.')]), 'Rewrite the following text: Need this by Friday.')
  for (const input of ['请改写上条消息：谢谢', '格式化项目里的文件：index.ts', '分析复杂问题：1 + 1',
    '请改写：', 'Rewrite the previous message: notes', 'Extract code and run it: example', '请改写' + ' '.repeat(97) + '搜索：材料']) {
    assert.equal(directInput([msg(input)]), undefined, input)
  }
  assert.equal(directInput([{ ...msg(prompt), content: [...msg(prompt).content, { type: 'image' }] }]), undefined)
  assert.equal(directInput([msg(prompt), msg('补充附件')]), undefined)
  assert.equal(directFits({ ...policy.workers[0], contextWindow: 1024 }, prompt, 1024), false)
})

test('direct reservations share slots and cooldown with worker jobs', async () => {
  const gateway = new Gateway(async () => 'synthetic')
  let startJob!: () => void
  const started = new Promise<void>(resolve => { startJob = resolve })
  const tasks = new Tasks(gateway, undefined, async (_session, _endpoint, _model, _messages, signal) => {
    startJob()
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    signal.throwIfAborted()
    throw new Error('worker was not cancelled')
  })
  const controller = new AbortController()
  const owner = { session: 'session', turn: 1, signal: controller.signal, include: new Set<string>() }
  const a = tasks.reserveDirect(policy, () => true)!
  const b = tasks.reserveDirect(policy, () => true)!
  assert.equal(a.model.id, 'qwen-a')
  assert.equal(b.model.id, 'qwen-b')
  assert.equal(tasks.reserveDirect(policy, () => true), undefined)
  const [queued] = tasks.dispatch(owner, 'batch', [{ kind: 'analysis', objective: 'Count', input: 'abc' }], policy)!
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(tasks.forCall('batch')[0].status, 'queued')
  a.release()
  await started
  assert.equal(tasks.reserveDirect(policy, () => true), undefined)
  b.release({ phase: 'direct', requestedModel: 'qwen-b', startedAt: Date.now(), elapsedMs: 1, error: 'RATE_LIMIT' })
  controller.abort()
  tasks.cancel(owner.session)
  assert.equal(tasks.reserveDirect(policy, () => true), undefined)
  assert.equal(tasks.forCall('batch')[0].id, queued?.id)
  assert.equal(tasks.timing(owner.session, owner.turn).batches[0].tasks, 1)
  assert.ok(Number.isFinite(tasks.timing(owner.session, owner.turn).batches[0].wallMs))
  assert.ok(Number.isFinite(tasks.timing(owner.session, owner.turn).workers[0].executionMs))
  tasks.dispose()
})

test('direct reservation learns recent first output times and only considers fitting models', () => {
  const tasks = new Tasks(new Gateway(async () => 'synthetic'))
  for (const model of policy.workers) {
    for (let i = 0; i < 3; i++) {
      const route = tasks.reserveDirect(policy, candidate => candidate === model)!
      route.release({ phase: 'direct', requestedModel: model.id, startedAt: Date.now(),
        elapsedMs: 100, firstTextMs: model.id === 'qwen-a' ? 80 : 20 })
    }
  }
  const best = tasks.reserveDirect(policy, () => true)!
  assert.equal(best.model.id, 'qwen-b')
  best.release()
  tasks.dispose()
})

function sse(packets: object[], done = true) {
  return new Response(packets.map(value => 'data: ' + JSON.stringify(value) + '\n\n').join('')
    + (done ? 'data: [DONE]\n\n' : ''), { headers: { 'content-type': 'text/event-stream' } })
}

async function attempt(reply: Response, signal?: AbortSignal) {
  let request: any
  const gateway = new Gateway(async () => 'synthetic', async (_url, options) => {
    request = JSON.parse(String(options?.body))
    return reply
  })
  const results: ModelAttempt[] = []
  const events: any[] = []
  const stream = streamDirect(gateway, endpoint, policy.workers[0], '提取姓名：王明', 256, signal,
    result => results.push(result))
  let fallback: string | undefined
  let error: unknown
  try {
    while (true) {
      const chunk = await stream.next()
      if (chunk.done) { fallback = chunk.value; break }
      events.push(chunk.value)
    }
  } catch (cause) { error = cause }
  return { request, events, fallback, error, results }
}

test('streams only the present request and records the gateway model and first text', async () => {
  const result = await attempt(sse([{ model: 'qwen-revision', choices: [{ delta: { reasoning_content: 'private' } }] },
    { choices: [{ delta: { content: '王明' }, finish_reason: 'stop' }] }]))
  assert.equal(result.request.model, 'qwen-a')
  assert.equal(result.request.tools, undefined)
  assert.deepEqual(result.request.messages.map((row: any) => row.role), ['system', 'user'])
  assert.equal(result.request.messages[1].content, '提取姓名：王明')
  assert.equal(result.events.find(row => row.type === 'text-delta').text, '王明')
  assert.equal(result.events.some(row => row.type === 'reasoning-delta'), false)
  assert.equal(result.results[0].responseModel, 'qwen-revision')
  assert.ok(Number.isFinite(result.results[0].firstTextMs))
  const missing = await attempt(sse([{ choices: [{ delta: { content: '王明' }, finish_reason: 'stop' }] }]))
  assert.equal(missing.results[0].responseModel, undefined)
  assert.equal(missing.results[0].requestedModel, 'qwen-a')
})

test('only signals a fallback before text, and cancellation never switches', async () => {
  const limited = await attempt(new Response(null, { status: 429, headers: { 'retry-after': '3' } }))
  assert.equal(limited.fallback, 'RATE_LIMIT')
  assert.equal(limited.results[0].retryAfter, 3000)
  assert.deepEqual(limited.events, [])
  const tool = await attempt(sse([{ choices: [{ delta: { tool_calls: [{ index: 0 }] } }] }]))
  assert.equal(tool.fallback, 'UNEXPECTED_TOOL')
  const broken = await attempt(sse([{ choices: [{ delta: { content: 'partial' } }] }], false))
  assert.equal(broken.fallback, undefined)
  assert.equal(broken.events.some(row => row.type === 'text-delta'), true)
  assert.equal((broken.error as GatewayError).code, 'LMO_STREAM_INTERRUPTED')
  const cancelled = await attempt(sse([]), AbortSignal.abort())
  assert.equal(cancelled.fallback, undefined)
  assert.equal(cancelled.results[0].error, 'CANCELLED')
})

test('reports stalled direct calls as timeouts before emitting text', async () => {
  const gateway = new Gateway(async () => 'synthetic', async (_url, options) => new Promise((_, reject) => {
    options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true })
  }))
  const seen: ModelAttempt[] = []
  const keepAlive = setTimeout(() => {}, 1000)
  try {
    const stream = streamDirect(gateway, endpoint, policy.workers[0], '提取姓名：王明', 256, undefined,
      result => seen.push(result), 5, 500)
    assert.deepEqual(await stream.next(), { done: true, value: 'TIMEOUT' })
    assert.equal(seen[0].error, 'TIMEOUT')
  } finally { clearTimeout(keepAlive) }
})

test('reads turn metadata after reopen without recording user input or returning another session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lmo-route-'))
  try {
    const history = new TurnHistory(dir)
    const trace: TurnTrace = { session: 'one', turn: 1, signal: new AbortController().signal, include: new Set(),
      startedAt: Date.now() - 100, input: 'private material', fallback: 'RATE_LIMIT', attempts: [
        { phase: 'direct', requestedModel: 'qwen-a', startedAt: Date.now() - 90, elapsedMs: 10, error: 'RATE_LIMIT' },
        { phase: 'primary', requestedModel: 'deepseek', responseModel: 'deepseek-actual',
          startedAt: Date.now() - 80, elapsedMs: 65, firstReasoningMs: 4, firstTextMs: 11 },
        { phase: 'after-collect', requestedModel: 'deepseek', startedAt: Date.now() - 15, elapsedMs: 10 },
      ] }
    const tasks = new Tasks(new Gateway(async () => 'synthetic'))
    await history.finish(trace, tasks)
    const reopened = new TurnHistory(dir)
    const saved = await reopened.read('one', 1)
    assert.equal(saved.fallback, 'RATE_LIMIT')
    assert.equal(saved.attempts[1].responseModel, 'deepseek-actual')
    assert.equal(JSON.stringify(saved).includes('private material'), false)
    assert.equal(await reopened.read('two', 1), undefined)
    const report = summarize([{ trace: saved, accepted: true, elapsedMs: 100, firstTextMs: 31 }], 1000)
    assert.equal(report.deepSeekCalls, 2)
    assert.equal(report.primaryFirstReasoningP95Ms, 4)
    assert.equal(report.primaryReasoningToTextP95Ms, 7)
    assert.equal(report.directCalls, 1)
    assert.equal(report.rateLimits, 1)
    assert.equal(report.primaryAfterCollectP95Ms, 10)
  } finally { await rm(dir, { recursive: true, force: true }) }
})
