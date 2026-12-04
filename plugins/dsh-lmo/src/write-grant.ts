import { projectPath, type Patch } from './workspace.ts'

type Scope = { path: string; directory: boolean; createOnly: boolean }
export type WriteGrant = 'project' | Scope[]

export function writeGrant(text: string): WriteGrant | undefined {
  const scoped: Scope[] = []
  let project = false
  let fence: string | undefined
  for (const line of text.split(/\r?\n/).map(value => value.trim())) {
    const marker = /^(?:`{3,}|~{3,})/.exec(line)?.[0]
    if (marker && !fence) { fence = marker; continue }
    if (fence) {
      if (marker?.startsWith(fence) && line === marker) fence = undefined
      continue
    }
    if (/^本轮允许修改项目文件[。！!：:]?$/.test(line)) project = true
    const request = /^(?:我)?授权[，,：:]?\s*仅限\s+(.+?)\s+(新建|新增|修改|写入)文件(?:\s*[（(]推荐[）)])?[。！!]?$/.exec(line)
    if (!request) continue
    for (const raw of request[1].split(/[,，、]/)) {
      const target = raw.trim().replace(/^(?:`([^`]+)`|「([^」]+)」)$/u, '$1$2')
      const directory = /[/\\]$/.test(target)
      try {
        scoped.push({ path: projectPath(directory ? target.slice(0, -1) : target), directory,
          createOnly: ['新建', '新增'].includes(request[2]) })
      } catch { return undefined }
    }
  }
  return scoped.length ? scoped : project ? 'project' : undefined
}

export function authorizePatch(grant: WriteGrant | undefined, patch: Patch) {
  if (!grant) throw new Error('LMO_WRITE_AUTHORIZATION_REQUIRED')
  if (grant === 'project') return
  for (const file of patch.files) {
    const path = projectPath(file.path)
    if (!grant.some(target => (target.directory ? path.startsWith(target.path + '/') : path === target.path)
      && (!target.createOnly || !file.tracked && file.preimage === null))) {
      throw new Error(`LMO_PATCH_OUTSIDE_AUTHORIZED_SCOPE: ${path}`)
    }
  }
}
