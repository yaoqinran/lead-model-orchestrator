import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import type { Tasks, Turn } from './tasks.ts'
import type { ReportInput, ReportJob } from './report-route.ts'
import type { ReportAudit } from './report-quality.ts'
import type { ModelCallCount, ModelUsage } from './model-activity.ts'

export type ModelAttempt = {
  phase: 'direct' | 'primary' | 'after-collect' | 'report-prep' | 'report-hedge' | 'after-report' | 'report-recovery' | 'report-repair' | 'final-resume'
  requestedModel: string
  responseModel?: string
  startedAt: number
  elapsedMs: number
  firstReasoningMs?: number
  firstTextMs?: number
  error?: string
  failureDetail?: string
  retryAfter?: number
  usage?: ModelUsage
}

export type TurnTrace = Turn & {
  startedAt: number
  input?: string
  firstSubstantiveMs?: number
  report?: ReportInput
  reportJob?: ReportJob
  reportProgress?: { stage: 'preparing' | 'waiting' | 'assisting' | 'review'; model?: string }
  reportOutcome?: { route: 'upfront' | 'hedged'; model?: string }
  reportQuality?: { repaired: number; remaining: number; audit?: ReportAudit }
  fallback?: string
  collected?: boolean
  attempts: ModelAttempt[]
}

export class TurnHistory {
  private readonly saving = new Map<string, { data: object; write: Promise<void> }>()

  constructor(private readonly directory: string) {}

  private path(session: string, turn: number) {
    const scope = createHash('sha256').update(session).digest('hex')
    return join(this.directory, scope, String(turn) + '.json')
  }

  finish(trace: TurnTrace, tasks: Tasks, modelCalls?: ModelCallCount[]) {
    if (!trace.attempts.length && !modelCalls?.length) return
    const firstText = trace.attempts.filter(row => row.firstTextMs !== undefined && row.error !== 'LMO_REPORT_REPLACED')
      .map(row => row.startedAt + row.firstTextMs!)
    const data = { turn: trace.turn, fallback: trace.fallback, reportOutcome: trace.reportOutcome, attempts: trace.attempts.slice(),
      elapsedMs: Date.now() - trace.startedAt,
      modelCalls, reportQuality: trace.reportQuality,
      firstSubstantiveMs: trace.firstSubstantiveMs,
      firstTextMs: firstText.length ? Math.max(0, Math.min(...firstText) - trace.startedAt) : undefined,
      ...tasks.timing(trace.session, trace.turn) }
    const path = this.path(trace.session, trace.turn)
    const prior = this.saving.get(path)
    const write = (prior?.write.catch(() => {}) ?? Promise.resolve()).then(async () => {
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path + '.tmp', JSON.stringify(data), { mode: 0o600 })
      await rename(path + '.tmp', path)
    })
    this.saving.set(path, { data, write })
    const clear = () => { if (this.saving.get(path)?.write === write) this.saving.delete(path) }
    void write.then(clear, clear)
    return write
  }

  async read(session: string, turn: number) {
    const path = this.path(session, turn)
    const pending = this.saving.get(path)
    if (pending) return pending.data
    try { return JSON.parse(await readFile(path, 'utf8')) }
    catch (error: any) { if (error.code !== 'ENOENT') throw error }
  }
}
