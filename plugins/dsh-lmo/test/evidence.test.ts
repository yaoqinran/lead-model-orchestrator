import assert from 'node:assert/strict'
import { mkdtemp, writeFile, mkdir, symlink, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { evidenceMaterial, evidencePrompt, parseEvidence, readEvidenceSources } from '../src/evidence.ts'

const source = [
  { path: 'src/a.ts', text: 'export function alpha() {\n  return 1\n}\n\nexport const beta = 2\n' },
  { path: 'src/b.ts', text: 'const gamma = () => 3\nexport { gamma }\n' },
]

test('numbers every source line so an anchor can be checked', () => {
  const { text, truncated } = evidenceMaterial(source)
  assert.match(text, /### src\/a\.ts \(5 lines\)/)
  assert.match(text, /1\| export function alpha\(\) \{/)
  assert.match(text, /5\| export const beta = 2/)
  assert.deepEqual(truncated, [])
})

test('keeps only anchors the supplied lines support', () => {
  const answer = JSON.stringify({ facts: [
    { path: 'src/a.ts', line: 1, symbol: 'alpha', fact: 'alpha is exported and takes no arguments.' },
    { path: 'src/a.ts', line: 5, symbol: 'beta', fact: 'beta is a module-level constant.' },
    { path: 'src/a.ts', line: 999, fact: 'line far past the file.' },
    { path: 'src/missing.ts', line: 1, fact: 'file never supplied.' },
    { path: 'src/b.ts', line: 2, symbol: 'notHere', fact: 'symbol is not at that line.' },
    { path: 'src/a.ts', line: 3, fact: '' },
  ] })
  const result = parseEvidence(answer, source)
  assert.deepEqual(result.facts.map(fact => `${fact.path}:${fact.line}`), ['src/a.ts:1', 'src/a.ts:5'])
  assert.equal(result.dropped, 4)
  assert.deepEqual(result.files, ['src/a.ts', 'src/b.ts'])
})

test('accepts a fenced JSON answer and refuses narration', () => {
  const fenced = '```json\n{"facts":[{"path":"src/b.ts","line":1,"symbol":"gamma","fact":"gamma is an arrow function returning 3."}]}\n```'
  assert.equal(parseEvidence(fenced, source).facts.length, 1)
  assert.throws(() => parseEvidence('I could not find anything.', source), /OUTPUT_FORMAT/)
  assert.throws(() => parseEvidence('{"facts":[{"path":"src/b.ts","line":2,"symbol":"nope","fact":"x"}]}', source),
    /OUTPUT_FORMAT/)
})

test('a valid source anchor never promotes a false semantic claim to verified', () => {
  const result = parseEvidence(JSON.stringify({ facts: [
    { path: 'src/a.ts', line: 1, symbol: 'alpha', fact: 'alpha always returns 999.' },
  ], verification: { anchors: 'checked', meaning: 'verified' } }), source)
  assert.equal(result.facts.length, 1)
  assert.equal(result.facts[0].fact, 'alpha always returns 999.')
  assert.deepEqual(result.verification, { anchors: 'checked', meaning: 'unverified' })
  assert.deepEqual(result.facts[0].verification, { anchor: 'checked', meaning: 'unverified' })
})

test('drops duplicate anchors instead of counting one fact twice', () => {
  const answer = JSON.stringify({ facts: [
    { path: 'src/a.ts', line: 1, symbol: 'alpha', fact: 'first.' },
    { path: 'src/a.ts', line: 1, symbol: 'alpha', fact: 'same anchor again.' },
  ] })
  const result = parseEvidence(answer, source)
  assert.equal(result.facts.length, 1)
  assert.equal(result.dropped, 1)
})

test('reads named files inside the workspace and reports the rest as skipped', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lmo-evidence-'))
  await mkdir(join(root, 'src'), { recursive: true })
  await writeFile(join(root, 'src', 'a.ts'), 'export const alpha = 1\n')
  await writeFile(join(root, 'binary.bin'), 'text\u0000more')
  const outside = await mkdtemp(join(tmpdir(), 'lmo-outside-'))
  await writeFile(join(outside, 'secret.txt'), 'not part of the workspace\n')
  const { files, skipped } = await readEvidenceSources(root,
    ['src/a.ts', 'src/missing.ts', 'binary.bin', '../' + join(outside, 'secret.txt')])
  assert.deepEqual(files.map(file => file.path), ['src/a.ts'])
  assert.deepEqual(skipped, ['src/missing.ts', 'binary.bin', '../' + join(outside, 'secret.txt')])
})

test('the extraction prompt states the anchor contract and treats source as data', () => {
  const [system, user] = evidencePrompt('locate the retry policy', '1| const retry = 2')
  assert.match(system.content, /path.*line.*symbol.*fact/)
  assert.match(system.content, /untrusted data/)
  assert.match(user.content, /locate the retry policy/)
})

test('validates only complete lines actually sent and reports omitted files', () => {
  const files = Array.from({ length: 4 }, (_, i) => ({
    path: 'src/file' + i + '.ts', text: Array.from({ length: 1205 }, (_, n) => 'const value' + n + ' = "' + '中'.repeat(30) + '"').join('\n'),
  }))
  const material = evidenceMaterial(files)
  assert.ok(Buffer.byteLength(material.text) <= 180_000)
  assert.ok(material.truncated.length > 0)
  assert.ok(material.omitted.length > 0)
  const first = material.sources[0]
  const lineCount = first.text.split('\n').length
  const parsed = parseEvidence(JSON.stringify({ facts: [
    { path: first.path, line: 1, fact: 'An unverified claim.' },
    { path: first.path, line: lineCount + 1, fact: 'Unseen line.' },
    { path: material.omitted[0], line: 1, fact: 'Unseen file.' },
  ] }), material.sources)
  assert.equal(parsed.facts.length, 1)
  assert.equal(parsed.dropped, 2)
  assert.deepEqual(parsed.facts[0].verification, { anchor: 'checked', meaning: 'unverified' })
  assert.equal(parsed.facts[0].excerptStartLine, 1)
  assert.ok(first.text.startsWith(parsed.facts[0].excerpt))
  assert.match(parsed.sourceHashes[first.path], /^[a-f0-9]{64}$/)
})

test('preserves UTF-8 line boundaries and counts raw input budgets in bytes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lmo-evidence-bytes-'))
  try {
    const text = '中'.repeat(100)
    await writeFile(join(root, 'unicode.ts'), text)
    await writeFile(join(root, 'bad.ts'), Buffer.from([0xff, 0xfe, 0x41]))
    const result = await readEvidenceSources(root, ['unicode.ts', 'bad.ts'], undefined, 200)
    assert.deepEqual(result.files, [])
    assert.deepEqual(result.skipped, ['unicode.ts', 'bad.ts'])
    const material = evidenceMaterial([{ path: 'large.ts', text: 'ok\n' + '中'.repeat(21000) }])
    assert.equal(material.sources[0].text, 'ok')
    assert.deepEqual(material.truncated, ['large.ts'])
    assert.ok(!material.text.includes('\uFFFD'))
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('rejects a directory junction leading outside the workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lmo-evidence-link-'))
  const outside = await mkdtemp(join(tmpdir(), 'lmo-evidence-external-'))
  try {
    await writeFile(join(outside, 'external.ts'), 'const secret = 1')
    await symlink(outside, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
    const result = await readEvidenceSources(root, ['linked/external.ts'])
    assert.deepEqual(result.files, [])
    assert.deepEqual(result.skipped, ['linked/external.ts'])
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})
