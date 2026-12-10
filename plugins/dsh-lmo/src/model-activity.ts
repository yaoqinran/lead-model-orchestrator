import { modelIdFrom, usageFrom } from './gateway.ts'

export type ModelUsage = NonNullable<ReturnType<typeof usageFrom>>
export type ModelCallCount = { model: string; count: number; requestMs?: number; averageRate?: number; estimated?: boolean }
type Role = 'lead' | 'worker' | 'standalone'

const windowMs = 3000

class ModelStream {
  private gatewayCount?: number
  private firstCounterAt?: number
  private lastCounterAt?: number
  private firstOutputAt?: number
  private lastOutputAt?: number
  private estimatedTokens = 0
  private gatewaySamples: { time: number; count: number }[] = []
  private estimates: { time: number; count: number }[] = []
  dispatchedAt?: number
  endedAt?: number
  model: string
  usage?: ModelUsage

  constructor(readonly role: Role, model: string) { this.model = model }

  observe(packet: any, time: number) {
    this.trim(time)
    this.model = modelIdFrom(packet?.model) ?? this.model
    this.usage = usageFrom(packet?.usage) ?? this.usage
    const output = packet?.usage?.completion_tokens
    if (Number.isSafeInteger(output) && output >= 0 && (this.gatewayCount === undefined || output > this.gatewayCount)) {
      this.firstCounterAt ??= time
      this.lastCounterAt = time
      if (this.gatewayCount !== undefined) this.gatewaySamples.push({ time, count: output - this.gatewayCount })
      else this.gatewaySamples.push({ time, count: 0 })
      this.gatewayCount = output
    }
    const delta = packet?.choices?.[0]?.delta
    if (!delta) return
    const text = [delta.content, delta.reasoning_content ?? delta.reasoning,
      ...(Array.isArray(delta.tool_calls) ? delta.tool_calls.map((call: any) => call.function?.arguments) : [])]
      .filter(value => typeof value === 'string').join('')
    if (!text) return
    let units = 0
    for (const char of text) units += char.length > 1 || char.charCodeAt(0) >= 0x2e80 ? 1 : 0.25
    this.firstOutputAt ??= time
    this.lastOutputAt = time
    this.estimatedTokens += units
    this.estimates.push({ time, count: units })
  }

  generation() {
    const start = this.firstOutputAt ?? this.firstCounterAt
    const end = this.lastOutputAt ?? this.lastCounterAt
    if (start === undefined || end === undefined || end - start < 500) return undefined
    const reported = (this.lastCounterAt ?? -Infinity) >= end ? this.gatewayCount : undefined
    return { ms: end - start, tokens: reported ?? this.estimatedTokens, estimated: reported === undefined }
  }

  private trim(now: number) {
    this.gatewaySamples = this.gatewaySamples.filter(sample => now - sample.time <= windowMs)
    this.estimates = this.estimates.filter(sample => now - sample.time <= windowMs)
  }

  snapshot(now: number) {
    this.trim(now)
    const exact = this.gatewaySamples.length > 1
    const samples = exact ? this.gatewaySamples : this.estimates
    const span = now - (samples[0]?.time ?? now)
    const rate = samples.length > 1 && span >= 500
      ? samples.slice(1).reduce((sum, point) => sum + point.count, 0) / (span / 1000) : undefined
    return { role: this.role, model: this.model, rate, estimated: !exact }
  }
}

export class ModelActivity {
  private readonly sessions = new Map<string, Set<ModelStream>>()
  private readonly turns = new Map<string, { turn: number; requests: ModelStream[] }>()

  constructor(private readonly now: () => number = () => performance.now()) {}

  startTurn(session: string, turn: number) {
    if (this.turns.get(session)?.turn === turn) return
    this.turns.set(session, { turn, requests: [] })
  }

  finishTurn(session: string, turn: number): ModelCallCount[] {
    const ledger = this.turns.get(session)
    if (!ledger || ledger.turn !== turn) return []
    this.turns.delete(session)
    const endedAt = this.now()
    const totals = new Map<string, { count: number; requestMs: number; ms: number; tokens: number; estimated: boolean }>()
    for (const stream of ledger.requests) {
      const total = totals.get(stream.model) ?? { count: 0, requestMs: 0, ms: 0, tokens: 0, estimated: false }
      total.count++
      total.requestMs += Math.max(0, (stream.endedAt ?? endedAt) - stream.dispatchedAt!)
      const sample = stream.generation()
      if (sample) {
        total.ms += sample.ms
        total.tokens += sample.tokens
        total.estimated ||= sample.estimated
      }
      totals.set(stream.model, total)
    }
    return [...totals].map(([model, { count, requestMs, ms, tokens, estimated }]) =>
      ({ model, count, requestMs, ...(ms > 0 ? { averageRate: tokens * 1000 / ms, estimated } : {}) }))
  }

  discardTurn(session: string) { this.turns.delete(session) }

  begin(session: string | undefined, role: Role, model: string) {
    const stream = new ModelStream(role, model)
    const ledger = session && role !== 'standalone' ? this.turns.get(session) : undefined
    let current: Set<ModelStream> | undefined
    return {
      dispatched: () => {
        if (!session || current) return
        current = this.sessions.get(session) ?? new Set<ModelStream>()
        current.add(stream)
        this.sessions.set(session, current)
        stream.dispatchedAt = this.now()
        ledger?.requests.push(stream)
      },
      observe: (packet: unknown) => stream.observe(packet, this.now()),
      end: () => {
        if (current) stream.endedAt ??= this.now()
        current?.delete(stream)
        if (session && current?.size === 0 && this.sessions.get(session) === current) this.sessions.delete(session)
        return stream.usage
      },
    }
  }

  forSession(session: string) {
    return [...(this.sessions.get(session) ?? [])].map(stream => stream.snapshot(this.now()))
  }
}
