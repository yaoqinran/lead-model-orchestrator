import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Tasks, type Job } from '../src/tasks.ts'

const pool = {
  endpoints: [{ id: 'e1', name: 'local', baseURL: 'http://127.0.0.1:1', protocol: 'openai-completions' }],
  primary: { endpoint: 'e1', id: 'lead', contextWindow: 64_000 },
  workers: [{ endpoint: 'e1', id: 'worker', contextWindow: 64_000 }],
  parallel: 1, adaptive: false, autoRoute: false, codeTimeoutMinutes: 15, primaryMaxTokens: 4096,
} as any

async function settled(tasks: Tasks, owner: any, id: string) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const [row] = tasks.get(owner, [id]) as any[]
    if (row && !['queued', 'running', 'retrying'].includes(row.status)) return row
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('task did not settle')
}

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), 'lmo-evidence-task-'))
  await mkdir(join(root, 'src'), { recursive: true })
  await writeFile(join(root, 'src', 'a.ts'), 'export function alpha() {\n  return 1\n}\n')
  return root
}

const owner = (cwd: string) => ({ session: 's1', turn: 1, signal: new AbortController().signal, cwd, include: new Set<string>() })

test('an evidence job reads the named files and returns checked anchors', async () => {
  const cwd = await workspace()
  const call = owner(cwd)
  let seen: any
  const tasks = new Tasks(null as any, undefined, (async (_session, _endpoint, _model, messages) => {
    seen = messages
    return {
      message: { role: 'assistant', content: JSON.stringify({ facts: [
        { path: 'src/a.ts', line: 1, symbol: 'alpha', fact: 'alpha is exported and takes no arguments.' },
        { path: 'src/a.ts', line: 99, fact: 'line outside the file.' },
      ] }) },
      usage: { prompt_tokens: 40, completion_tokens: 20 }, finishReason: 'stop', responseModel: 'worker-qwen',
    }
  }) as any)
  const [row] = tasks.dispatch(call, 'call-1', [{ kind: 'evidence', objective: 'locate alpha', paths: ['src/a.ts'] }] as Job[], pool)
  const done = await settled(tasks, call, row.id)
  assert.equal(done.status, 'succeeded')
  assert.equal(done.model, 'worker-qwen')
  const output = JSON.parse((await tasks.collect(call, [row.id], call.signal, true, false))[0].output as string)
  assert.deepEqual(output.facts.map(({ excerpt, excerptStartLine, verification, ...fact }: any) => fact), [
    { path: 'src/a.ts', line: 1, symbol: 'alpha', fact: 'alpha is exported and takes no arguments.' },
  ])
  assert.equal(output.dropped, 1)
  assert.deepEqual(output.verification, { anchors: 'checked', meaning: 'unverified' })
  assert.match(output.facts[0].excerpt, /export function alpha/)
  assert.deepEqual(output.facts[0].verification, { anchor: 'checked', meaning: 'unverified' })
  assert.match(output.sourceHashes['src/a.ts'], /^[a-f0-9]{64}$/)
  assert.deepEqual(output.files, ['src/a.ts'])
  assert.match(seen[1].content, /1\| export function alpha/)
  tasks.dispose()
})

test('an evidence job fails cleanly when none of the named files can be read', async () => {
  const cwd = await workspace()
  const call = owner(cwd)
  const tasks = new Tasks(null as any, undefined, (async () => {
    throw new Error('the worker must not be called')
  }) as any)
  const [row] = tasks.dispatch(call, 'call-2', [{ kind: 'evidence', objective: 'locate alpha', paths: ['src/missing.ts'] }] as Job[], pool)
  const done = await settled(tasks, call, row.id)
  assert.equal(done.status, 'failed')
  assert.equal(done.error, 'LMO_EVIDENCE_EMPTY')
  const result = (await tasks.collect(call, [row.id], call.signal, false, false))[0]
  const diagnostic = JSON.parse(result.output!)
  assert.equal(diagnostic.requestedRoot, cwd)
  assert.deepEqual(diagnostic.issues, [{ path: 'src/missing.ts', reason: 'NOT_FOUND' }])
  tasks.dispose()
})

test('an evidence job without a file list is rejected before it is queued', async () => {
  const cwd = await workspace()
  const tasks = new Tasks(null as any, undefined, (async () => { throw new Error('unused') }) as any)
  assert.throws(() => tasks.dispatch(owner(cwd), 'call-3',
    [{ kind: 'evidence', objective: 'locate alpha' }] as Job[], pool), /LMO_FILE_LIMIT/)
  tasks.dispose()
})

test('explicit evidence root overrides the session directory and keeps partial diagnostics', async () => {
  const cwd = await workspace()
  const root = await workspace()
  const call = owner(cwd)
  const tasks = new Tasks(null as any, undefined, (async () => ({
    message: { role: 'assistant', content: JSON.stringify({ facts: [
      { path: 'src/a.ts', line: 1, symbol: 'alpha', fact: 'alpha is exported.' },
    ] }) }, finishReason: 'stop',
  })) as any)
  try {
    const [row] = tasks.dispatch(call, 'explicit', [{ kind: 'evidence', root,
      objective: 'locate alpha', paths: ['src/a.ts', 'missing.ts'] }], pool)
    assert.equal((await settled(tasks, call, row.id)).status, 'succeeded')
    const result = JSON.parse((await tasks.collect(call, [row.id], call.signal, false, false))[0].output!)
    assert.equal(result.requestedRoot, root)
    assert.ok(result.resolvedRoot)
    assert.deepEqual(result.files, ['src/a.ts'])
    assert.deepEqual(result.issues, [{ path: 'missing.ts', reason: 'NOT_FOUND' }])
  } finally { tasks.dispose() }
})

test('missing explicit roots preserve diagnostics without invoking a worker', async () => {
  const cwd = await workspace()
  const call = owner(cwd)
  const root = join(cwd, 'missing-root')
  const tasks = new Tasks(null as any, undefined, (async () => { throw new Error('unused') }) as any)
  try {
    const [row] = tasks.dispatch(call, 'missing-root', [{ kind: 'evidence', root,
      objective: 'locate alpha', paths: ['src/a.ts'] }], pool)
    const done = await settled(tasks, call, row.id)
    assert.equal(done.error, 'LMO_EVIDENCE_ROOT_UNAVAILABLE')
    const result = JSON.parse((await tasks.collect(call, [row.id], call.signal, false, false))[0].output!)
    assert.equal(result.requestedRoot, root)
    assert.equal(result.resolvedRoot, null)
    assert.deepEqual(result.issues, [{ path: root, reason: 'ROOT_NOT_FOUND' }])
    assert.throws(() => tasks.dispatch(call, 'relative', [{ kind: 'evidence', root: 'relative',
      objective: 'locate alpha', paths: ['src/a.ts'] }], pool), /ROOT_INVALID/)
  } finally { tasks.dispose() }
})

test('a code job with evidence-only root receives actionable feedback', async () => {
  const cwd = await workspace()
  const tasks = new Tasks(null as any, undefined, (async () => { throw new Error('unused') }) as any)
  try {
    assert.throws(() => tasks.dispatch(owner(cwd), 'wrong-root', [{
      kind: 'code', root: cwd, objective: 'implement alpha', paths: ['src/a.ts'],
    }], pool), /LMO_ROOT_NOT_ALLOWED:.*omit root/)
  } finally { tasks.dispose() }
})
