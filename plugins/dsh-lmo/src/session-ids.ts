/**
 * Reconcile the session identifier a model call arrives with.
 *
 * `agent/pre-step`, the tool scope and every session event address the real
 * session (`session-…`). The LLM boundary may carry a derived identifier
 * instead: DS Bot's cache-affinity hook freezes the request with a hashed
 * prompt-cache key (`h:session:…`) and re-enters `llm/stream`, so every later
 * listener and the adapter only see that copy. Keying per-session bookkeeping
 * by `options.sessionId` therefore missed the turn trace and the session the UI
 * polls for.
 *
 * The turn's AbortSignal is the object both sides share, so binding
 * signal → session in `agent/pre-step` restores the association without
 * guessing at the derived form. Every mismatch observed while resolving is
 * remembered, so the same rewrite is recognized on later calls even if the
 * turn signal no longer reaches the adapter.
 */
export class SessionIds {
  private readonly bySignal = new WeakMap<object, string>()
  private readonly byAlias = new Map<string, string>()
  private static readonly aliasLimit = 512

  /** Remember which session the coming model calls belong to. */
  bind(signal: unknown, session: string) {
    if (signal !== null && typeof signal === 'object') this.bySignal.set(signal, session)
  }

  /** The real session behind one model call, when it can be established. */
  of(options: { sessionId?: unknown; signal?: unknown } | undefined): string | undefined {
    const id = typeof options?.sessionId === 'string' ? options.sessionId : undefined
    const signal = options?.signal
    const bound = (signal !== null && typeof signal === 'object' ? this.bySignal.get(signal) : undefined)
      ?? (id === undefined ? undefined : this.byAlias.get(id))
    if (bound === undefined) return id !== undefined && !derived.test(id) ? id : undefined
    if (id !== undefined && id !== bound) this.remember(id, bound)
    return bound
  }

  private remember(id: string, session: string) {
    this.byAlias.delete(id)
    this.byAlias.set(id, session)
    if (this.byAlias.size > SessionIds.aliasLimit) {
      const oldest = this.byAlias.keys().next()
      if (!oldest.done) this.byAlias.delete(oldest.value)
    }
  }
}

/** A provider-facing identifier with a scheme prefix is derived, never a session id. */
const derived = /^[a-z][a-z0-9_-]*:/i
