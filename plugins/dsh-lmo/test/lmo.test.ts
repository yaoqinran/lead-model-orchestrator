import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { importableProvider, parsePool, PROTOCOL } from '../src/config.ts'
import { Gateway, progressBudget, usageFrom } from '../src/gateway.ts'
import { meterWorkerCalls } from '../src/metering.ts'
import { Tasks } from '../src/tasks.ts'
import { Scheduling } from '../src/scheduling.ts'
import { compareReports } from '../bench/recommend.mjs'
import { applyReviewed, IsolatedWorkspace, projectPath, rollbackLatest } from '../src/workspace.ts'

const git = (cwd: string, ...args: string[]) => promisify(execFile)('git', args, { cwd, windowsHide: true })
const pool = parsePool({
  endpoints: [{ id: 'internal', name: 'Test', baseURL: 'http://127.0.0.1/v1', protocol: PROTOCOL }],
  primary: { endpoint: 'internal', id: 'test-lead' },
  workers: [{ endpoint: 'internal', id: 'test-worker' }], parallel: 2,
})

test('reports an actual worker call once under its provider and keeps token buckets disjoint', async () => {
  let requests = 0
  const gateway = new Gateway(async () => 'synthetic', async () => {
    requests++
    return Response.json({ model: 'worker-revision', usage: { prompt_tokens: 100, completion_tokens: 20,
      prompt_cache_hit_tokens: 30, prompt_cache_miss_tokens: 67, prompt_tokens_details: { cache_write_tokens: 3 },
      completion_tokens_details: { reasoning_tokens: 5 } }, choices: [{ message: { role: 'assistant', content: 'ok' } }] })
  })
  const llm = {}
  const chunks: any[] = []
  const ctx = { llm, async *waterfall(service: object, event: string, options: any, next: () => AsyncIterable<unknown>) {
    assert.equal(service, llm)
    assert.equal(event, 'llm/stream')
    assert.equal(options.provider, 'test-provider')
    assert.equal(options.model, 'test-worker')
    assert.equal(options.sessionId, 'parent')
    for await (const chunk of next()) { chunks.push(chunk); yield chunk }
  } }
  const completion = meterWorkerCalls(ctx, gateway)
  const result = await completion('parent', { ...pool.endpoints[0], provider: 'test-provider' }, pool.workers[0],
    [{ role: 'user', content: 'probe' }], AbortSignal.timeout(2000), {})
  assert.equal(result.message.content, 'ok')
  assert.equal(requests, 1)
  assert.deepEqual(chunks, [{ type: 'usage', usage: { inputTokens: 67, outputTokens: 20, cacheReadTokens: 30,
    cacheWriteTokens: 3, totalTokens: 120 } },
  { type: 'finish', reason: { kind: 'stop' }, replayState: { response: { responseModel: 'worker-revision' } } }])
  assert.equal(usageFrom({ completion_tokens: 5 }), undefined)
})

test('validates a unique lead, endpoint bindings and local credential addresses', () => {
  assert.equal(pool.primary.id, 'test-lead')
  assert.equal(pool.adaptive, true)
  assert.equal(pool.codeTimeoutMinutes, 15)
  assert.equal(pool.primaryMaxTokens, 16_384)
  assert.equal(parsePool({ ...pool, primaryMaxTokens: 8192 }).primaryMaxTokens, 8192)
  assert.throws(() => parsePool({ ...pool, primaryMaxTokens: 32_769 }), /primary output token limit/)
  assert.equal(parsePool({ ...pool, codeTimeoutMinutes: 30 }).codeTimeoutMinutes, 30)
  assert.throws(() => parsePool({ ...pool, codeTimeoutMinutes: 2 }), /code task timeout/)
  assert.equal(parsePool({ ...pool, adaptive: false }).adaptive, false)
  assert.throws(() => parsePool({ ...pool, workers: [pool.primary] }), /distinct/)
  assert.throws(() => parsePool({ ...pool, endpoints: [{ ...pool.endpoints[0], baseURL: 'http://name:secret@localhost/v1' }] }),
    /embedded credentials/)
  for (const path of ['.git/config', '../outside', 'C:\\file.txt', 'src/file.txt:stream', 'src/AUX']) {
    assert.throws(() => projectPath(path), /LMO_PATH/)
  }
})

test('imports Chat Completions catalogs and persists the provider binding alongside manual endpoints', () => {
  const profile = { api: PROTOCOL, baseURL: 'http://127.0.0.1/v1/', apiKeyEnv: 'PROVIDER_KEY',
    models: [{ id: 'test-lead', name: 'Lead', contextWindow: 128_000 }, { id: 'test-worker' }] }
  const source = importableProvider('test-provider', 'Existing Provider', profile)
  assert.equal(source?.baseURL, 'http://127.0.0.1/v1')
  assert.deepEqual(source?.models.map(row => [row.id, row.contextWindow]), [['test-lead', 128_000], ['test-worker', 64_000]])
  assert.equal(importableProvider('test-provider', 'Existing Provider', { ...profile, api: 'openai-responses' }), undefined)
  assert.throws(() => importableProvider('test-provider', 'Existing Provider', { ...profile, baseURL: 'http://user:key@localhost/v1' }))
  const imported = parsePool({ ...pool, endpoints: [{ ...pool.endpoints[0], provider: 'test-provider' }] })
  assert.equal(imported.endpoints[0].provider, 'test-provider')
  assert.equal(parsePool(pool).endpoints[0].provider, undefined)
})

test('converts fragmented OpenAI SSE while preserving terminal usage packets', async () => {
  const raw = 'data: {"choices":[{"delta":{"content":"OK"}}]}\r\n\r\n' +
    'data: {"choices":[{"finish_reason":"stop","delta":{}}],"usage":{"prompt_tokens":1,"completion_tokens":2}}\n\n' +
    'data: [DONE]\n'
  const fetcher: typeof fetch = async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from(raw.slice(0, 18)))
      controller.enqueue(Buffer.from(raw.slice(18)))
      controller.close()
    },
  }))
  const gateway = new Gateway(async () => 'synthetic', fetcher)
  const events = []
  for await (const event of gateway.stream(pool.endpoints[0], {}, AbortSignal.timeout(3000))) events.push(event)
  assert.equal(events[0].choices[0].delta.content, 'OK')
  assert.equal(events[1].usage.completion_tokens, 2)
})

test('lead stream can exceed its idle window while progressing and stops after a stall', async () => {
  const budget = progressBudget(undefined, 200, 3000)
  try {
    for (let i = 0; i < 3; i++) {
      await delay(90, undefined, { signal: budget.signal })
      budget.progress()
    }
    assert.equal(budget.signal.aborted, false)
    await assert.rejects(delay(500, undefined, { signal: budget.signal }), { name: 'AbortError' })
    assert.equal(budget.timedOut(), true)
  } finally { budget.close() }
})

test('reassembles worker tool calls from SSE and counts progress and usage once', async () => {
  const packets = [
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'write', function: { name: 'write_project_file', arguments: '{"path":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"example.txt"}' } }] }, finish_reason: 'tool_calls' }] },
    { choices: [], model: 'actual-worker', usage: { prompt_tokens: 8, completion_tokens: 2 } },
  ]
  let progress = 0
  let metered = 0
  const gateway = new Gateway(async () => 'synthetic', async (_url, options) => {
    assert.equal(JSON.parse(String(options?.body)).stream, true)
    return new Response(packets.map(packet => 'data: ' + JSON.stringify(packet) + '\n\n').join('') + 'data: [DONE]\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } })
  })
  const response = await gateway.complete(pool.endpoints[0], pool.workers[0].id, [], AbortSignal.timeout(1500), {
    onProgress: () => progress++, onUsage: () => metered++,
  })
  assert.equal(response.message.tool_calls?.[0].function.arguments, '{"path":"example.txt"}')
  assert.equal(response.responseModel, 'actual-worker')
  assert.equal(response.finishReason, 'tool_calls')
  assert.equal(progress, 2)
  assert.equal(metered, 1)
})

test('lead stream keeps its overall deadline and respects turn cancellation', async () => {
  const budget = progressBudget(undefined, 500, 140)
  const owner = new AbortController()
  const cancelled = progressBudget(owner.signal)
  try {
    await delay(70)
    budget.progress()
    await assert.rejects(delay(500, undefined, { signal: budget.signal }), { name: 'AbortError' })
    assert.equal(budget.timedOut(), true)
    owner.abort()
    assert.equal(cancelled.signal.aborted, true)
    assert.equal(cancelled.timedOut(), false)
  } finally { budget.close(); cancelled.close() }
})

test('queues real worker attempts, retries bounded transient failures and persists activity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lmo-test-'))
  let calls = 0
  const fake: typeof fetch = async () => {
    if (++calls === 1) return new Response(null, { status: 429, headers: { 'retry-after': '0.01' } })
    await delay(10)
    return Response.json({ choices: [{ message: { role: 'assistant', content: 'Verified.' } }] })
  }
  const gateway = new Gateway(async () => 'synthetic', fake)
  const file = join(root, 'activity.json')
  const service = new Tasks(gateway, file)
  try {
    const owner = { session: 'session', turn: 1, signal: new AbortController().signal, include: new Set<string>() }
    const [task] = service.dispatch(owner, 'call', [{ kind: 'analysis', input: 'text', objective: 'review' }], pool)
    assert.equal(task?.status, 'queued')
    assert.equal(JSON.parse(JSON.stringify(task)).status, 'queued')
    const [result] = await service.collect(owner, [task!.id], AbortSignal.timeout(5000), true, false)
    assert.equal(result.status, 'succeeded')
    assert.equal(result.model, 'test-worker')
    assert.equal(result.attempt, 2)
    assert.equal(result.progress, 'model')
    assert.ok(result.progressAt! >= result.queuedAt)
    assert.equal(result.deadlineAt! - result.queuedAt, 5 * 60_000)
    assert.equal(result.output, 'Verified.')
    assert.throws(() => service.get({ ...owner, turn: 2 }, [task!.id]), /NOT_FOUND/)
    await service.flush()
    const reopened = new Tasks(gateway, file)
    await reopened.restore()
    assert.equal(reopened.forCall('call')[0].status, 'succeeded')
    const queued = reopened.dispatch(owner, 'after-restart', [
      { kind: 'analysis', input: 'text', objective: 'review again' },
      { kind: 'analysis', input: 'text', objective: 'review separately' },
    ], pool)
    const restored = await reopened.collect(owner, queued.map(row => row.id), AbortSignal.timeout(5000), true, false)
    assert.deepEqual(restored.map(row => row.parallelLimit), [1, 1])
    reopened.dispose()
    await reopened.flush()
    const [cancelled] = service.dispatch(owner, 'cancel', [{ kind: 'analysis', input: 'text', objective: 'review' }], pool)
    service.cancel(owner.session, owner.turn)
    assert.equal(service.forCall('cancel')[0].id, cancelled?.id)
    assert.equal(service.forCall('cancel')[0].status, 'cancelled')
  } finally {
    service.dispose()
    await service.flush()
    await rm(root, { recursive: true, force: true })
  }
})

test('reduces shared-gateway concurrency on 429 and restores one slot per four healthy completions', () => {
  const scheduling = new Scheduling()
  const now = Date.now()
  const sample = { gateway: 'shared', route: 'model', kind: 'analysis' as const, elapsedMs: 1_000 }
  scheduling.observe({ ...sample, at: now, outcome: 'RATE_LIMIT', retryAfter: 1_000 }, now)
  assert.deepEqual(scheduling.limits('shared', 4, now), { cap: 1, until: now + 1_000 })
  assert.equal(scheduling.limits('other', 4, now).cap, 4)
  scheduling.observe({ ...sample, at: now + 500, outcome: 'ok' }, now + 500)
  for (let count = 1; count <= 12; count++) {
    const at = now + 1_000 + count
    scheduling.observe({ ...sample, at, outcome: 'ok' }, at)
    assert.equal(scheduling.limits('shared', 4, at).cap, 1 + Math.floor(count / 4))
  }
  assert.equal(scheduling.speed('model', 'analysis', now + 2_000), 1_000)
  assert.equal(scheduling.speed('model', 'code', now + 2_000), undefined)
})

test('tuning gate measures all spend and rejects acceptance, p95 or rate-limit regressions', () => {
  const report = (overrides: object = {}) => ({ intervalMs: 25_000, repeat: 20,
    results: Array.from({ length: 20 }, (_, i) => ({ mode: 'lmo', sample: 'sample', accepted: i !== 0,
      elapsedMs: 1_000, primaryTokens: 200, rateLimitEvents: 0, ...(i === 0 ? {} : overrides) })) })
  assert.equal(compareReports(report(), report({ primaryTokens: 180 })).eligible, true)
  assert.equal(compareReports(report(), report({ primaryTokens: 180, elapsedMs: 1_001 })).eligible, false)
  assert.equal(compareReports(report(), report({ primaryTokens: 180, rateLimitEvents: 1 })).eligible, false)
  const losesDelivery = report({ primaryTokens: 180 })
  losesDelivery.results[1].accepted = false
  assert.equal(compareReports(report(), losesDelivery).reason, 'acceptance_regression')
  const incomplete = report()
  incomplete.results.pop()
  assert.throws(() => compareReports(incomplete, report()), /at least 20/)
})

test('dispatches two jobs concurrently with a single worker model and cancels in-flight requests', async () => {
  const requests: AbortSignal[] = []
  const gateway = new Gateway(async () => 'synthetic', async (_url, options) => {
    requests.push(options!.signal!)
    await delay(1000, undefined, { signal: options!.signal! })
    return Response.json({ choices: [{ message: { role: 'assistant', content: 'Verified.' } }] })
  })
  const service = new Tasks(gateway)
  try {
    const owner = { session: 'session', turn: 1, signal: new AbortController().signal, include: new Set<string>() }
    const job = { kind: 'analysis', input: 'text', objective: 'check' } as const
    service.dispatch(owner, 'parallel', [job, job], pool)
    await delay(10)
    assert.equal(requests.length, 2)
    assert.deepEqual(service.forCall('parallel').map(row => row.status), ['running', 'running'])
    service.cancel(owner.session, owner.turn)
    assert.ok(requests.every(signal => signal.aborted))
    assert.deepEqual(service.forCall('parallel').map(row => row.status), ['cancelled', 'cancelled'])
  } finally { service.dispose() }
})

test('retries a stalled worker within the original task deadline', async context => {
  const setTimer = globalThis.setTimeout
  context.mock.method(globalThis, 'setTimeout', (callback: (...args: any[]) => void, ms?: number, ...args: any[]) =>
    setTimer(callback, ms === 120_000 ? 35 : ms, ...args))
  let calls = 0
  let firstSignal: AbortSignal | undefined
  const gateway = new Gateway(async () => 'synthetic', async (_url, options) => {
    if (++calls === 1) {
      firstSignal = options?.signal ?? undefined
      await delay(5_000, undefined, { signal: firstSignal })
    }
    return Response.json({ choices: [{ message: { role: 'assistant', content: 'Recovered.' } }] })
  })
  const service = new Tasks(gateway)
  try {
    const signal = AbortSignal.timeout(5_000)
    const owner = { session: 'stall', turn: 1, signal, include: new Set<string>() }
    const [task] = service.dispatch(owner, 'stall', [{ kind: 'analysis', input: 'input', objective: 'check' }], pool)
    const [result] = await service.collect(owner, [task.id], signal, true, false)
    assert.equal(firstSignal?.aborted, true)
    assert.equal(result.status, 'succeeded')
    assert.equal(result.attempt, 2)
    assert.equal(result.deadlineAt, task.deadlineAt)
  } finally { service.dispose() }
})

test('rejects directory grants with a file-path hint and retries truncated worker output without accepting it', async () => {
  const budgets: number[] = []
  const gateway = new Gateway(async () => 'synthetic', async (_url, options) => {
    budgets.push(JSON.parse(String(options?.body)).max_tokens)
    return Response.json({ choices: [{ finish_reason: budgets.length === 1 ? 'length' : 'stop',
      message: { role: 'assistant', content: budgets.length === 1 ? 'Incomplete draft.' : 'Complete draft.' } }] })
  })
  const service = new Tasks(gateway)
  const signal = AbortSignal.timeout(5000)
  const owner = { session: 'session', turn: 1, cwd: process.cwd(), signal, include: new Set<string>() }
  try {
    assert.throws(() => service.dispatch(owner, 'invalid', [{ kind: 'code', objective: 'Review', paths: ['test/'] }], pool),
      /LMO_EXPECTED_FILE_PATH/)
    const [task] = service.dispatch(owner, 'analysis', [{ kind: 'analysis', objective: 'Review', input: 'example' }], pool)
    const [result] = await service.collect(owner, [task.id], signal, true, false)
    assert.equal(result.output, 'Complete draft.')
    assert.equal(result.verified, false)
    assert.equal(result.attempt, 2)
    assert.deepEqual(budgets, [1536, 4096])
  } finally { service.dispose() }
})

test('rejects escaped source newlines in a requested single-line FIXED_CODE result', async () => {
  let requests = 0
  const gateway = new Gateway(async () => 'synthetic', async () => Response.json({ choices: [{ message: {
    role: 'assistant', content: ++requests === 1 ? 'FIXED_CODE: def f():\\n    return 1' : "FIXED_CODE: def f(): return '\\n'",
  } }] }))
  const service = new Tasks(gateway)
  const signal = AbortSignal.timeout(5000)
  const owner = { session: 'session', turn: 1, signal, include: new Set<string>() }
  try {
    const [task] = service.dispatch(owner, 'analysis', [{ kind: 'analysis', objective: 'Use one-line FIXED_CODE:', input: 'example' }], pool)
    const [result] = await service.collect(owner, [task.id], signal, true, false)
    assert.equal(result.attempt, 2)
    assert.equal(result.output, "FIXED_CODE: def f(): return '\\n'")
    assert.equal(result.verified, false)
  } finally { service.dispose() }
})

test('isolated edits preserve the index and block dirty-file conflicts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lmo-git-test-'))
  const storage = join(root, 'recovery')
  const signal = AbortSignal.timeout(15_000)
  try {
    await git(root, 'init', '-q')
    await git(root, 'config', 'core.autocrlf', 'true')
    await writeFile(join(root, 'a.txt'), 'initial\n')
    await git(root, 'add', 'a.txt')
    await git(root, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'baseline')
    await writeFile(join(root, 'a.txt'), 'initial\r\n')
    const converted = await IsolatedWorkspace.create(root, ['a.txt'], new Set(), signal)
    try {
      assert.equal(await converted.action('read_project_file', '{"path":"a.txt"}'), 'initial\n')
      await converted.action('write_project_file', JSON.stringify({ path: 'a.txt', content: 'changed\n' }))
      await applyReviewed(await converted.finish(signal), signal, () => {}, storage)
      assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'changed\r\n')
    } finally { await converted.dispose() }
    await writeFile(join(root, 'a.txt'), 'user edit\n')
    await git(root, 'add', 'a.txt')
    const indexBefore = (await git(root, 'write-tree')).stdout
    await assert.rejects(IsolatedWorkspace.create(root, ['a.txt'], new Set(), signal), /DIRTY_FILE/)
    const isolated = await IsolatedWorkspace.create(root, ['a.txt', 'new.txt'], new Set(['a.txt']), signal)
    try {
      assert.equal(await isolated.action('read_project_file', '{"path":"a.txt"}'), 'user edit\n')
      await assert.rejects(isolated.action('read_project_file', '{"path":"README.md"}'), /NOT_ADMITTED/)
      await assert.rejects(isolated.action('bash', '{}'), /DENIED/)
      await isolated.action('write_project_file', JSON.stringify({ path: 'a.txt', content: 'user edit\nworker fix\n' }))
      await isolated.action('write_project_file', JSON.stringify({ path: 'new.txt', content: 'new file\n' }))
      const patch = await isolated.finish(signal)
      assert.match(patch.diff, /\+worker fix/)
      assert.match(patch.diff, /\+new file/)
      await assert.rejects(applyReviewed(patch, signal, () => { throw new Error('READ_ONLY') }, storage), /READ_ONLY/)
      assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'user edit\n')
      await applyReviewed(patch, signal, () => {}, storage)
      assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'user edit\nworker fix\n')
      assert.equal(await readFile(join(root, 'new.txt'), 'utf8'), 'new file\n')
      assert.equal((await git(root, 'write-tree')).stdout, indexBefore)
      await writeFile(join(root, 'a.txt'), 'user changed again\n')
      await assert.rejects(applyReviewed(patch, signal, () => {}, storage), /CONFLICT/)
      assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'user changed again\n')
    } finally { await isolated.dispose() }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('applies in a folder without Git and rolls back from a durable snapshot without overwriting later edits', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'lmo-grant-test-'))
  const storage = join(cwd, 'recovery')
  const path = 'lmo-collab-test/sample.txt'
  const signal = AbortSignal.timeout(15_000)
  let calls = 0
  const gateway = new Gateway(async () => 'synthetic', async () => Response.json({ choices: [{ message: ++calls === 1
    ? { role: 'assistant', content: null, tool_calls: [path, 'original.txt'].map((path, index) => ({ id: 'patch' + index,
      type: 'function', function: { name: 'write_project_file', arguments: JSON.stringify({ path, content: 'verified\n' }) },
    })) } : { role: 'assistant', content: 'Prepared the isolated changes.' } }] }))
  const service = new Tasks(gateway)
  try {
    await writeFile(join(cwd, 'original.txt'), 'original\n')
    const first = { session: 'session', turn: 1, cwd, signal, include: new Set<string>() }
    const [task] = service.dispatch(first, 'dispatch', [{ kind: 'code', objective: 'Prepare test edits', paths: [path, 'original.txt'] }], pool)
    const [ready] = await service.collect(first, [task.id], signal, true, false)
    assert.equal(ready.status, 'succeeded')
    assert.match(ready.patch!.diff, /\+verified/)
    await assert.rejects(readFile(join(cwd, path)), { code: 'ENOENT' })
    const next = { ...first, turn: 2 }
    const [prior] = await service.collect(next, [task.id], signal, false, false)
    const patch = service.reviewed(next, task.id, prior.patch!.revision)
    assert.throws(() => service.reviewed({ ...next, session: 'another' }, task.id, patch.id), /NOT_FOUND/)
    assert.equal(patch.head, null)
    assert.match(patch.diff, /\+verified/)
    assert.equal(await readFile(join(cwd, 'original.txt'), 'utf8'), 'original\n')
    const blocked = join(cwd, 'blocked')
    await writeFile(blocked, 'unavailable')
    await assert.rejects(applyReviewed(patch, signal, () => {}, blocked))
    await assert.rejects(readFile(join(cwd, path)), /ENOENT/)
    const applied = await applyReviewed(patch, signal, () => {}, storage)
    service.applied(next, task.id, applied.paths, applied.id)
    assert.equal(await readFile(join(cwd, path), 'utf8'), 'verified\n')
    assert.throws(() => service.reviewed(next, task.id, patch.id), /NOT_FOUND/)
    await assert.rejects(readFile(join(cwd, '.git')), /ENOENT/)
    service.dispose()
    await writeFile(join(cwd, 'original.txt'), 'later user edit\n')
    await assert.rejects(rollbackLatest(patch.root, storage, signal, () => {}, applied.id), /ROLLBACK_CONFLICT/)
    assert.equal(await readFile(join(cwd, path), 'utf8'), 'verified\n')
    assert.equal(await readFile(join(cwd, 'original.txt'), 'utf8'), 'later user edit\n')
    await writeFile(join(cwd, 'original.txt'), 'verified\n')
    await rollbackLatest(patch.root, storage, signal, () => {})
    await assert.rejects(readFile(join(cwd, path)), /ENOENT/)
    await assert.rejects(access(join(cwd, 'lmo-collab-test')), /ENOENT/)
    assert.equal(await readFile(join(cwd, 'original.txt'), 'utf8'), 'original\n')
    await assert.rejects(rollbackLatest(patch.root, storage, signal, () => {}, applied.id), /NOT_FOUND/)
  } finally {
    service.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})
