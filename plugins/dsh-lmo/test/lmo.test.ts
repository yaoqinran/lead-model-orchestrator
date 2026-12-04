import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { importableProvider, parsePool, PROTOCOL } from '../src/config.ts'
import { Gateway } from '../src/gateway.ts'
import { Tasks } from '../src/tasks.ts'
import { applyReviewed, IsolatedWorkspace, projectPath } from '../src/workspace.ts'
import { authorizePatch, writeGrant } from '../src/write-grant.ts'

const git = (cwd: string, ...args: string[]) => promisify(execFile)('git', args, { cwd, windowsHide: true })
const pool = parsePool({
  endpoints: [{ id: 'internal', name: 'Test', baseURL: 'http://127.0.0.1/v1', protocol: PROTOCOL }],
  primary: { endpoint: 'internal', id: 'test-lead' },
  workers: [{ endpoint: 'internal', id: 'test-worker' }], parallel: 2,
})

test('validates a unique lead, endpoint bindings and local credential addresses', () => {
  assert.equal(pool.primary.id, 'test-lead')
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
    assert.equal(result.output, 'Verified.')
    assert.throws(() => service.get({ ...owner, turn: 2 }, [task!.id]), /NOT_FOUND/)
    await service.flush()
    const reopened = new Tasks(gateway, file)
    await reopened.restore()
    assert.equal(reopened.forCall('call')[0].status, 'succeeded')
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

test('isolated edits preserve the index and block dirty-file conflicts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lmo-git-test-'))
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
      await applyReviewed(await converted.finish(signal), signal, () => {})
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
      await assert.rejects(applyReviewed(patch, signal, () => { throw new Error('READ_ONLY') }), /READ_ONLY/)
      assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'user edit\n')
      await applyReviewed(patch, signal, () => {})
      assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'user edit\nworker fix\n')
      assert.equal(await readFile(join(root, 'new.txt'), 'utf8'), 'new file\n')
      assert.equal((await git(root, 'write-tree')).stdout, indexBefore)
      await writeFile(join(root, 'a.txt'), 'user changed again\n')
      await assert.rejects(applyReviewed(patch, signal, () => {}), /CONFLICT/)
      assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'user changed again\n')
    } finally { await isolated.dispose() }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('previews a patch without write authorization and applies it with a later scoped grant', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'lmo-grant-test-'))
  const path = 'lmo-collab-test/sample.txt'
  const signal = AbortSignal.timeout(15_000)
  let calls = 0
  const gateway = new Gateway(async () => 'synthetic', async () => Response.json({ choices: [{ message: ++calls === 1
    ? { role: 'assistant', content: null, tool_calls: [{ id: 'patch', type: 'function', function: {
      name: 'write_project_file', arguments: JSON.stringify({ path, content: 'verified\n' }),
    } }] } : { role: 'assistant', content: 'Created the isolated file.' } }] }))
  const service = new Tasks(gateway)
  try {
    await git(cwd, 'init', '-q')
    await git(cwd, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'baseline', '--allow-empty')
    const first = { session: 'session', turn: 1, cwd, signal, include: new Set<string>() }
    const [task] = service.dispatch(first, 'dispatch', [{ kind: 'code', objective: 'Prepare a test file', paths: [path] }], pool)
    const [ready] = await service.collect(first, [task.id], signal, true, false)
    assert.equal(ready.status, 'succeeded')
    assert.match(ready.patch!.diff, /\+verified/)
    await assert.rejects(readFile(join(cwd, path)), { code: 'ENOENT' })
    const next = { ...first, turn: 2 }
    const [prior] = await service.collect(next, [task.id], signal, false, false)
    const patch = service.reviewed(next, task.id, prior.patch!.revision)
    assert.throws(() => service.reviewed({ ...next, session: 'another' }, task.id, patch.id), /NOT_FOUND/)
    assert.throws(() => authorizePatch(writeGrant('是否授权修改？'), patch), /AUTHORIZATION_REQUIRED/)
    assert.equal(writeGrant('请解释下面的授权格式\n```\n授权，仅限 lmo-collab-test/ 新建文件\n```'), undefined)
    assert.throws(() => authorizePatch(writeGrant('授权，仅限 lmo-collab-test-other/ 新建文件'), patch), /OUTSIDE/)
    const grant = writeGrant('授权，仅限 `lmo-collab-test/` 新建文件（推荐）')
    assert.throws(() => authorizePatch(grant, { ...patch, files: [{ ...patch.files[0], tracked: true }] }), /OUTSIDE/)
    assert.throws(() => authorizePatch(grant, { ...patch, files: [{ ...patch.files[0], preimage: Buffer.from('old') }] }), /OUTSIDE/)
    const applied = await applyReviewed(patch, signal, () => authorizePatch(grant, patch))
    service.applied(next, task.id, applied)
    assert.equal(await readFile(join(cwd, path), 'utf8'), 'verified\n')
    assert.throws(() => service.reviewed(next, task.id, patch.id), /NOT_FOUND/)
  } finally {
    service.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})
