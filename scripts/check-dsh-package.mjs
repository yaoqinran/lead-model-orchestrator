import assert from 'node:assert/strict'
import { access, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve, relative } from 'node:path'
import { execFileSync } from 'node:child_process'

const root = fileURLToPath(new URL('../', import.meta.url))
const manifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))
const plugin = JSON.parse(await readFile(resolve(root, 'plugins/dsh-lmo/package.json'), 'utf8'))
for (const key of ['name', 'version', 'license']) assert.equal(manifest[key], plugin[key], `${key} differs`)
assert.equal(manifest.engines.dsh, plugin.engines.dsh)
assert.deepEqual(manifest.dsh.client, plugin.dsh.client)
assert.ok(manifest.scripts.prepare, 'Git installations must build the entry points')
for (const path of [manifest.dsh.bundle.patch, ...Object.values(manifest.exports), './LICENSE']) {
  if (path.includes('*')) continue
  const absolute = resolve(root, path)
  assert.ok(!relative(root, absolute).startsWith('..'), `Path escapes package: ${path}`)
  await access(absolute)
}
const patch = await readFile(resolve(root, manifest.dsh.bundle.patch), 'utf8')
assert.ok(patch.includes(`name: '${manifest.name}'`), 'Bundle must load its own package')
assert.equal(await readFile(resolve(root, 'LICENSE'), 'utf8'), await readFile(resolve(root, 'plugins/dsh-lmo/LICENSE'), 'utf8'))
const [archive] = JSON.parse(execFileSync(process.execPath,
  [process.env.npm_execpath, 'pack', '--dry-run', '--ignore-scripts', '--json'], { cwd: root, encoding: 'utf8' }))
const included = new Set(archive.files.map(file => file.path))
for (const path of [manifest.dsh.bundle.patch, manifest.exports['.'], manifest.exports['./client'], manifest.exports['./icon'], './LICENSE', './plugins/dsh-lmo/locale/en.json', './plugins/dsh-lmo/locale/zh.json']) {
  assert.ok(included.has(path.replace(/^\.\//, '')), `Missing from packed archive: ${path}`)
}
console.log(`DSH root manifest and built entry points verified: ${manifest.name}@${manifest.version}`)
