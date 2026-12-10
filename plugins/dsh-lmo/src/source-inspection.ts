import { readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { projectPath, safePath } from './workspace.ts'

type Issue = { path: string; reason: string }
const MANIFEST = 'SOURCE-SNAPSHOT.json'

function reason(error: any) {
  return error.code === 'ENOENT' ? 'NOT_FOUND'
    : error.code === 'ENOTDIR' ? 'NOT_DIRECTORY'
    : ['EACCES', 'EPERM'].includes(error.code) ? 'ACCESS_DENIED'
    : error.message === 'LMO_PATH_ESCAPE' ? 'LINK_OR_PATH_ESCAPE'
    : error.message === 'LMO_PATH' ? 'INVALID_PATH' : 'INSPECTION_FAILED'
}

/** Inspect metadata only; a snapshot manifest supplies paths, never instructions. */
export async function inspectSource(root: string, paths?: string[], signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (typeof root !== 'string' || !isAbsolute(root) || root.includes('\0')) {
    throw new Error('LMO_EVIDENCE_ROOT_INVALID: provide an absolute source directory')
  }
  let resolvedRoot: string
  try {
    resolvedRoot = await realpath(root)
    if (!(await stat(resolvedRoot)).isDirectory()) throw Object.assign(new Error(), { code: 'ENOTDIR' })
  } catch (error) {
    signal?.throwIfAborted()
    return { requestedRoot: root, resolvedRoot: null, rootExists: false, files: [], issues: [{ path: root, reason: reason(error) }] }
  }
  const issues: Issue[] = []
  if (paths === undefined) {
    try {
      const file = await safePath(resolvedRoot, MANIFEST)
      const info = await stat(file)
      if (!info.isFile() || info.size > 64_000) throw new Error('MANIFEST_LIMIT')
      const bytes = await readFile(file, { signal })
      await safePath(resolvedRoot, MANIFEST)
      if (bytes.length > 64_000) throw new Error('MANIFEST_LIMIT')
      const manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)
        || !Object.values(manifest).every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/i.test(hash))) {
        throw new Error('MANIFEST_FORMAT')
      }
      paths = Object.keys(manifest)
    } catch (error: any) {
      signal?.throwIfAborted()
      issues.push({ path: MANIFEST, reason: error.message.startsWith('MANIFEST_') ? error.message : reason(error) })
      return { requestedRoot: root, resolvedRoot, rootExists: true, files: [], issues }
    }
  }
  if (!Array.isArray(paths) || !paths.length || paths.length > 12) throw new Error('LMO_FILE_LIMIT: inspect 1 to 12 individual file paths')
  paths = [...new Set(paths.map(projectPath))]
  const files: { path: string; exists: boolean; size?: number; reason?: string }[] = []
  for (const path of paths) {
    signal?.throwIfAborted()
    try {
      const info = await stat(await safePath(resolvedRoot, path))
      if (!info.isFile()) throw Object.assign(new Error(), { code: 'NOT_FILE' })
      files.push({ path, exists: true, size: info.size })
    } catch (error: any) {
      signal?.throwIfAborted()
      const failure = error.code === 'NOT_FILE' ? 'NOT_FILE' : reason(error)
      files.push({ path, exists: false, reason: failure })
      issues.push({ path, reason: failure })
    }
  }
  return { requestedRoot: root, resolvedRoot, rootExists: true, files, issues }
}
