import { execFileSync } from 'node:child_process'
import { mkdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const cwd = fileURLToPath(new URL('.', import.meta.url))
const destination = fileURLToPath(new URL('../../.lmo/', import.meta.url))
mkdirSync(destination, { recursive: true })

const [{ filename, version }] = JSON.parse(execFileSync(process.execPath,
  [process.env.npm_execpath, 'pack', '--json', '--pack-destination', destination], { cwd, encoding: 'utf8' }))
const archive = join(destination, `dsh-lmo-${version}.tgz`)
renameSync(join(destination, filename), archive)
console.log(archive)
