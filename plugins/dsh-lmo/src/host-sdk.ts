import { createRequire } from 'node:module'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'

// Desktop and an npm-launched Harness have different physical module roots.
// Resolve the host's own packages so an offline bundle never installs another
// Cordis, Schema, or tool registry into the profile.
export async function fromHarness(specifier: string): Promise<any> {
  try { return await import(specifier) } catch (error: any) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error
  }
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  const roots = [
    process.env.DSH_INSTALL_DIR && join(process.env.DSH_INSTALL_DIR, 'package.json'),
    resources && join(resources, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
    process.argv[1],
  ]
  for (const root of roots) {
    if (!root || !isAbsolute(root)) continue
    let resolved: string
    try { resolved = createRequire(root).resolve(specifier) } catch { continue }
    return import(pathToFileURL(resolved).href)
  }
  throw new Error(`LMO could not resolve Harness SDK package ${specifier}`)
}
