import { createHash } from 'node:crypto'

export type Outcome = 'ok' | 'RATE_LIMIT' | 'TIMEOUT'
export type Observation = {
  gateway: string; route: string; kind: 'analysis' | 'code' | 'lead' | 'direct'; outcome: Outcome
  at: number; elapsedMs: number; retryAfter?: number
}

const healthWindowMs = 30 * 60_000
const learningWindowMs = 7 * 24 * 60 * 60_000
const directWindowMs = 60_000
const recoverySuccesses = 4

export const identity = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

export class Scheduling {
  private readonly gateways = new Map<string, { successes: number; until: number; at: number }>()
  private readonly speeds = new Map<string, { count: number; elapsedMs: number; at: number }>()

  observe(sample: Observation, now = Date.now()) {
    if (!sample || !Number.isFinite(sample.at) || sample.at > now || now - sample.at >= learningWindowMs) return
    const { gateway, route, kind, at, outcome, elapsedMs, retryAfter } = sample
    if (outcome === 'ok' && kind !== 'lead' && Number.isFinite(elapsedMs) && elapsedMs >= 0) {
      const key = `${route}:${kind}`
      const old = this.speeds.get(key)
      const retained = old && at - old.at < (kind === 'direct' ? directWindowMs : learningWindowMs) ? old : undefined
      this.speeds.set(key, { count: (retained?.count ?? 0) + 1,
        elapsedMs: retained ? 0.75 * retained.elapsedMs + 0.25 * elapsedMs : elapsedMs, at })
    }
    if (now - at >= healthWindowMs) return
    const current = this.gateways.get(gateway)
    if (outcome === 'ok') {
      if (!current || at - current.at >= healthWindowMs || at < current.until) return
      if (++current.successes >= 3 * recoverySuccesses) this.gateways.delete(gateway)
      else current.at = at
      return
    }
    if (outcome !== 'RATE_LIMIT' && outcome !== 'TIMEOUT') return
    const cooldown = retryAfter && Number.isFinite(retryAfter) ? retryAfter : outcome === 'RATE_LIMIT' ? 2500 : 500
    this.gateways.set(gateway, { successes: 0,
      until: Math.max(current?.until ?? 0, at + Math.min(cooldown, 180_000)), at })
  }

  limits(gateway: string, configured: number, now: number) {
    const state = this.gateways.get(gateway)
    if (!state || now - state.at >= healthWindowMs) return { cap: configured, until: 0 }
    return { cap: Math.min(configured, 1 + Math.floor(state.successes / recoverySuccesses)), until: state.until }
  }

  speed(route: string, kind: 'analysis' | 'code' | 'direct', now: number) {
    const state = this.speeds.get(`${route}:${kind}`)
    return state && state.count >= 3 && now - state.at < (kind === 'direct' ? directWindowMs : learningWindowMs) ? state.elapsedMs : undefined
  }
}
