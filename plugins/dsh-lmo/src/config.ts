import manifest from '../package.json' with { type: 'json' }

export const ROUTE = 'lmo'
export const MODEL = 'lmo'
export const MODEL_LABEL = `LMO-${manifest.version.split('.').slice(0, 2).join('.')}`
export const ENDPOINT_LIMIT = 8
export const PROTOCOL = 'openai-completions'

export type Model = { id: string; endpoint: string; contextWindow: number }
export type Endpoint = { id: string; name: string; baseURL: string; protocol: typeof PROTOCOL; provider?: string }
export const CODE_TIMEOUT_MINUTES = 15
export const PRIMARY_MAX_TOKENS = 16_384
export type Pool = { endpoints: Endpoint[]; primary: Model; workers: Model[]; parallel: number; adaptive: boolean; autoRoute: boolean
  codeTimeoutMinutes: number; primaryMaxTokens: number }

export function asObject(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Expected an object')
  return input as Record<string, unknown>
}

export function bounded(value: unknown, maximum: number, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum || /[\x00-\x1f]/.test(value)) {
    throw new Error(`Invalid ${field}`)
  }
  return value.trim()
}

export function apiBase(value: unknown): string {
  const url = new URL(bounded(value, 2048, 'API address'))
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Use an HTTP or HTTPS API base without embedded credentials')
  }
  return url.href.replace(/\/$/, '')
}

export function endpointId(value: unknown): string {
  const id = bounded(value, 32, 'endpoint ID')
  if (!/^[a-z][a-z0-9-]*$/.test(id)) throw new Error('Invalid endpoint ID')
  return id
}

export function parsePool(input: unknown): Pool {
  const value = asObject(input)
  if (!Array.isArray(value.endpoints) || !value.endpoints.length || value.endpoints.length > ENDPOINT_LIMIT) {
    throw new Error('Configure between one and eight API endpoints')
  }
  const endpoints = value.endpoints.map(row => {
    const entry = asObject(row)
    if (entry.protocol !== PROTOCOL) throw new Error('Select OpenAI Chat Completions')
    return {
      id: endpointId(entry.id), name: bounded(entry.name, 80, 'endpoint name'),
      baseURL: apiBase(entry.baseURL), protocol: PROTOCOL,
      ...(entry.provider === undefined ? {} : { provider: bounded(entry.provider, 100, 'provider') }),
    } as Endpoint
  })
  const endpointIds = new Set(endpoints.map(entry => entry.id))
  if (endpointIds.size !== endpoints.length) throw new Error('Duplicate endpoint ID')
  const model = (raw: unknown): Model => {
    const entry = asObject(raw)
    const endpoint = endpointId(entry.endpoint)
    if (!endpointIds.has(endpoint)) throw new Error('Model endpoint is not configured')
    const contextWindow = entry.contextWindow ?? 64_000
    if (typeof contextWindow !== 'number' || !Number.isSafeInteger(contextWindow) || contextWindow < 4096) {
      throw new Error('Invalid model context window')
    }
    return { endpoint, id: bounded(entry.id, 200, 'model ID'), contextWindow }
  }
  if (!Array.isArray(value.workers) || !value.workers.length || value.workers.length > 16) {
    throw new Error('Select one primary and at least one secondary model')
  }
  const primary = model(value.primary)
  const workers = value.workers.map(model)
  const identities = new Set([primary, ...workers].map(row => `${row.endpoint}/${row.id}`))
  if (identities.size !== 1 + workers.length) throw new Error('Use distinct primary and secondary model routes')
  const parallel = value.parallel ?? 2
  if (typeof parallel !== 'number' || !Number.isInteger(parallel) || parallel < 1 || parallel > 4) {
    throw new Error('Concurrency must be between 1 and 4')
  }
  const autoRoute = value.autoRoute ?? true
  if (typeof autoRoute !== 'boolean') throw new Error('Invalid automatic routing setting')
  const adaptive = value.adaptive ?? true
  if (typeof adaptive !== 'boolean') throw new Error('Invalid adaptive scheduling setting')
  const codeTimeoutMinutes = value.codeTimeoutMinutes ?? CODE_TIMEOUT_MINUTES
  if (typeof codeTimeoutMinutes !== 'number' || !Number.isInteger(codeTimeoutMinutes) || codeTimeoutMinutes < 3 || codeTimeoutMinutes > 60) {
    throw new Error('Invalid code task timeout. Use 3 to 60 minutes.')
  }
  const primaryMaxTokens = value.primaryMaxTokens ?? PRIMARY_MAX_TOKENS
  if (typeof primaryMaxTokens !== 'number' || !Number.isInteger(primaryMaxTokens) || primaryMaxTokens < 1024 || primaryMaxTokens > 32_768) {
    throw new Error('Invalid primary output token limit. Use 1024 to 32768.')
  }
  return { endpoints, primary, workers, parallel, adaptive, autoRoute, codeTimeoutMinutes, primaryMaxTokens }
}

export function importableProvider(id: string, displayName: string, value: unknown) {
  const profile = asObject(value)
  if (profile.api !== PROTOCOL || typeof profile.apiKeyEnv !== 'string' || !Array.isArray(profile.models)) return undefined
  const baseURL = apiBase(profile.baseURL)
  const models = profile.models.flatMap(value => {
    const row = asObject(value)
    if (typeof row.id !== 'string' || !row.id.trim() || row.id.length > 200 || /[\x00-\x1f]/.test(row.id)) return []
    return [{ id: row.id, name: typeof row.name === 'string' ? row.name : row.id,
      contextWindow: Number.isSafeInteger(row.contextWindow) && Number(row.contextWindow) >= 4096
        ? Number(row.contextWindow) : 64_000 }]
  })
  if (!models.length) return undefined
  return { id: bounded(id, 100, 'provider'), name: bounded(displayName, 80, 'provider name'), baseURL,
    ref: profile.apiKeyEnv, models: [...new Map(models.map(row => [row.id, row])).values()] }
}
