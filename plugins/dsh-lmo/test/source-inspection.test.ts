import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { inspectSource } from '../src/source-inspection.ts'

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'lmo-inspection-'))
  await mkdir(join(root, 'src'))
  await writeFile(join(root, 'src/a.ts'), Buffer.from([0, 255, 254]))
  await writeFile(join(root, 'SOURCE-SNAPSHOT.json'), JSON.stringify({ 'src/a.ts': 'a'.repeat(64) }))
  return root
}

test('snapshot inspection discovers manifest paths and checks metadata without decoding source bodies', async () => {
  const root = await fixture()
  const result = await inspectSource(root)
  assert.equal(result.rootExists, true)
  assert.deepEqual(result.files, [{ path: 'src/a.ts', exists: true, size: 3 }])
  assert.deepEqual(result.issues, [])
  assert.equal('sourceHashes' in result, false) // The manifest hash was not verified.
})

test('explicit source inspection preserves per-file failures and distinguishes directories', async () => {
  const result = await inspectSource(await fixture(), ['src/a.ts', 'missing.ts', 'src'])
  assert.equal(result.files[0].exists, true)
  assert.deepEqual(result.issues, [{ path: 'missing.ts', reason: 'NOT_FOUND' }, { path: 'src', reason: 'NOT_FILE' }])
})

test('missing roots and missing manifests return actionable diagnostics without guessing files', async () => {
  const root = await fixture()
  const missing = await inspectSource(join(root, 'missing'))
  assert.equal(missing.rootExists, false)
  assert.equal(missing.issues[0].reason, 'NOT_FOUND')
  const noManifest = await inspectSource(join(root, 'src'))
  assert.equal(noManifest.rootExists, true)
  assert.deepEqual(noManifest.issues, [{ path: 'SOURCE-SNAPSHOT.json', reason: 'NOT_FOUND' }])
})

test('untrusted snapshot manifests cannot escape the source root or exceed the file limit', async () => {
  const root = await fixture()
  await writeFile(join(root, 'SOURCE-SNAPSHOT.json'), JSON.stringify({ '../outside.ts': 'a'.repeat(64) }))
  await assert.rejects(inspectSource(root), /LMO_PATH/)
  await assert.rejects(inspectSource(root, Array.from({ length: 13 }, (_, i) => `${i}.ts`)), /LMO_FILE_LIMIT/)
  await assert.rejects(inspectSource('relative'), /ROOT_INVALID/)
  const abort = new AbortController(); abort.abort()
  await assert.rejects(inspectSource(root, ['src/a.ts'], abort.signal), { name: 'AbortError' })
})
