import { classify as defaultClassifier } from './quota.mjs'

const WINDOW = 30_000, DAY7 = 7 * 86400_000
const delays = [15, 30, 60, 120, 240].map(n => n * 60_000)
const delay = n => delays[Math.min(n, delays.length - 1)]
// In-memory correlation evidence is ephemeral: bounded by count and by age, never a durable map.
const MAX_FAILURES = 64, FAILURE_TTL = 10 * 60_000
// Historical message search is bounded so a long later conversation cannot stall a pass.
const MAX_MESSAGE_PAGES = 20

export class Recovery {
  constructor({ client, classifier = defaultClassifier, evidence, readiness, quota, clock = Date.now, seed = [], write = async () => {}, log = () => {}, signal }) {
    Object.assign(this, { client, classifier, evidence, readiness, quota, clock, write, log, signal })
    this.entries = new Map(seed.map(e => [e.sessionID, { ...e }]))
    this.failures = new Map(); this.locks = new Set(); this.active = new Set(); this.writes = Promise.resolve()
    this.cycles = 0; this.noted = new Set()
  }
  note(key, event, fields) {
    if (this.noted.has(key)) return
    if (this.noted.size > 4096) this.noted.clear()
    this.noted.add(key)
    this.log('info', event, fields)
  }
  async persist() {
    const snapshot = [...this.entries.values()].map(e => ({ ...e }))
    const next = this.writes.catch(() => {}).then(() => this.write(snapshot))
    this.writes = next
    await next
  }
  remember(sessionID, event) {
    // Re-inserting refreshes insertion order, so the oldest correlation evidence is the first to go.
    this.failures.delete(sessionID)
    this.failures.set(sessionID, { ...event, seenAt: this.clock() })
    while (this.failures.size > MAX_FAILURES) this.failures.delete(this.failures.keys().next().value)
  }
  async event(event) {
    const id = event?.data?.sessionID
    if (!id) return
    if (event.type === 'session.execution.failed') this.remember(id, event)
    if (event.type === 'session.execution.failed' || event.type === 'rpc.opencode.goal.changed') await this.match(id)
    if (event.type === 'session.archived' || event.type === 'session.deleted') await this.cancel(id, event.type === 'session.deleted' ? 'deleted' : 'archived')
    // A step is real model progress: the previous unknown-reset series is over, not paused evidence.
    if (event.type === 'session.step.ended') await this.cancel(id, 'progress')
  }
  async cancel(id, reason) {
    const entry = this.entries.get(id)
    if (!entry) return
    this.entries.delete(id)
    try { await this.persist() } catch { /* The next durable write retries the snapshot. */ }
    this.log('info', 'recovery.cancelled', { sessionID: id, goalID: entry.goalID, pauseAt: entry.pauseAt, state: entry.state ?? 'waiting', reason })
  }
  correlates(failure, goal) {
    const message = failure.data?.error?.message
    return typeof message === 'string' && goal.reason === `The session failed: ${message}` && Number.isFinite(failure.created) && Number.isFinite(goal.updatedAt) && Math.abs(goal.updatedAt - failure.created) <= WINDOW
  }
  // Assistant-only pages, newest first, bounded by the pause timestamp: an old failure is still reachable
  // after later manual chat, and a long conversation cannot stall the pass.
  async historicalFailure(id, goal) {
    if (!this.client.messages) return undefined
    let cursor, pages = 0
    while (pages++ < MAX_MESSAGE_PAGES) {
      const page = await this.client.messages(id, { type: 'assistant', ...(cursor ? { cursor } : { order: 'desc' }) })
      const data = page?.data
      if (!Array.isArray(data)) return undefined
      for (const msg of data) {
        const created = msg?.time?.completed ?? msg?.time?.created
        const candidate = { type: 'session.execution.failed', created, data: { sessionID: id, error: msg?.error } }
        if (msg?.error && this.correlates(candidate, goal)) return candidate
      }
      const oldest = data.reduce((value, msg) => {
        const at = msg?.time?.completed ?? msg?.time?.created
        return Number.isFinite(at) ? Math.min(value, at) : value
      }, Infinity)
      // Any older page predates the pause itself, so the search is complete.
      if (Number.isFinite(oldest) && Number.isFinite(goal.updatedAt) && oldest < goal.updatedAt - WINDOW) return undefined
      cursor = page?.cursor?.next
      if (!cursor) return undefined
    }
    return undefined
  }
  async match(id, historical = false) {
    try {
      const session = await this.client.session(id)
      const directory = session?.location?.directory
      if (session?.id !== id || !directory || !session.time || session.time.archived != null) return
      const goal = await this.client.goal(id, directory)
      if (!goal || goal.status !== 'paused') return
      let failure = this.failures.get(id)
      if (failure && this.clock() - (failure.seenAt ?? 0) > FAILURE_TTL) { this.failures.delete(id); failure = undefined }
      // A cached failure for another pause must not suppress the historical evidence for this one.
      if (historical && !(failure && this.correlates(failure, goal))) failure = await this.historicalFailure(id, goal)
      let signal
      if (failure && this.correlates(failure, goal)) {
        const messages = await this.client.messages?.(id, { type: 'assistant' }).catch(() => undefined)
        signal = await this.classifier(failure, { session, goal, messages })
      }
      if (!signal && this.evidence) signal = await this.evidence({ session, goal })
      if (!signal || !(signal.notBefore === null || Number.isFinite(signal.notBefore))) return
      const previous = this.entries.get(id)
      if (previous?.goalID === goal.id && previous.pauseAt === goal.updatedAt) return
      const same = previous?.goalID === goal.id
      const now = this.clock()
      // A historical unknown-reset pause is aged from its real pause time, not from worker startup or
      // rediscovery after a restart, so an expired pause never gets another seven days.
      const observed = historical ? Math.min(now, goal.updatedAt) : now
      const start = same ? previous.seriesAt : observed
      const attempts = same ? previous.attempts ?? 0 : 0
      const nextAt = signal.notBefore ?? (this.quota?.supported(signal.source) ? now : now + delay(attempts))
      this.entries.set(id, {
        sessionID: id, goalID: goal.id, pauseAt: goal.updatedAt, directory,
        notBefore: signal.notBefore, ...(signal.source === 'codex' || signal.source === 'go' ? { source: signal.source } : {}),
        seriesAt: Number.isFinite(start) ? start : now, attempts, nextAt, state: 'waiting',
      })
      this.failures.delete(id)
      await this.persist()
      this.log('info', 'recovery.queued', {
        sessionID: id, goalID: goal.id, pauseAt: goal.updatedAt,
        source: signal.source ?? null, notBefore: signal.notBefore, nextAt,
      })
    } catch { /* Unavailable evidence never authorizes a resume. */ }
  }
  async reconcile() {
    if (!this.client.sessions) return
    let cursor, seen = new Set()
    do {
      const page = await this.client.sessions(cursor)
      if (!Array.isArray(page?.data)) throw new Error('Invalid session page')
      for (const session of page.data) if (session?.id) await this.match(session.id, true)
      cursor = page.cursor?.next
      if (cursor && seen.has(cursor)) break
      if (cursor) seen.add(cursor)
    } while (cursor)
  }
  // Resolves once in-flight checks and their durable writes settle, so a shutdown does not lose an
  // accepted intent or leave a detached write behind.
  async settle() {
    await Promise.allSettled([...this.active])
    await this.writes.catch(() => {})
  }
  async check() {
    const cycle = ++this.cycles
    const running = Promise.all([...this.entries.values()].map(e => this.checkEntry(e, cycle))).catch(() => {})
    this.active.add(running)
    try { await running } finally { this.active.delete(running) }
  }
  // The single pre-command verification, used both before the durable intent and again after it. It cannot
  // be atomic with the command (v2.4.2 has no compare-and-set), so it re-reads everything the user can change.
  async verify(entry) {
    const id = entry.sessionID
    const session = await this.client.session(id)
    if (!session || session.id !== id || !session.time || !session.location?.directory) return { status: 'unknown' }
    if (session.time.archived != null) return { status: 'cancel', reason: 'archived' }
    if (session.location.directory !== entry.directory) return { status: 'cancel', reason: 'moved' }
    // A staged revert is an explicit user hold: the native resume would arm work the user is reviewing.
    if (session.revert) return { status: 'hold', reason: 'revert' }
    const goal = await this.client.goal(id, session.location.directory)
    // The accepted resume is working: keep the record so a new pause in this continuous wait keeps its
    // series horizon. Real progress, archive, clear or replacement ends it elsewhere.
    if (goal?.id === entry.goalID && goal.status === 'active') return { status: 'running' }
    if (!goal || goal.id !== entry.goalID || goal.status !== 'paused' || goal.updatedAt !== entry.pauseAt) {
      const changedPause = goal?.status === 'paused' && goal.id === entry.goalID && goal.updatedAt !== entry.pauseAt
      const reason = !goal ? 'cleared' : goal.id !== entry.goalID ? 'replaced' : changedPause ? 'pause-changed' : ['complete', 'cancelled'].includes(goal.status) ? 'finished' : 'pause-changed'
      return { status: 'cancel', reason }
    }
    const active = await this.client.active()
    if (!active || typeof active !== 'object' || Array.isArray(active)) return { status: 'unknown' }
    if (active[id]) return { status: 'hold', reason: 'busy' }
    return { status: 'ok', session, goal }
  }
  async checkEntry(entry, cycle) {
    const id = entry.sessionID
    const fields = { sessionID: id, goalID: entry.goalID, pauseAt: entry.pauseAt, cycle, source: entry.source ?? null }
    const sent = entry.state === 'sent'
    const due = Math.max(entry.nextAt ?? entry.notBefore ?? 0)
    const hasQuotaSource = this.quota?.supported(entry.source)
    // The seven-day horizon ends the series even when the next gap has not elapsed yet.
    if (!sent && entry.state !== 'expired' && !hasQuotaSource && entry.notBefore === null && this.clock() >= (entry.seriesAt ?? this.clock()) + DAY7) {
      if (this.entries.get(id) === entry) {
        // A tombstone keeps the exact pause so rediscovery cannot start a second seven-day series.
        this.entries.set(id, { ...entry, state: 'expired' })
        try { await this.persist() } catch { /* Best effort tombstone. */ }
      }
      this.log('info', 'recovery.expired', { ...fields, state: 'expired' })
      return
    }
    // A sent entry is only observed for completion, archive, clear or replacement. That read does
    // not authorize another command, so it can run on every cycle instead of waiting for backoff.
    if (this.locks.has(id) || (!sent && this.clock() < due)) {
      if (this.locks.has(id)) return
      this.note(`scheduled:${id}:${entry.pauseAt}:${due}`, 'recovery.waiting-schedule', { ...fields, nextAt: due })
      return
    }
    this.locks.add(id)
    const current = () => this.entries.get(id) === entry
    const remove = async (reason, target = entry) => {
      if (this.entries.get(id) !== target) return
      this.entries.delete(id)
      try { await this.persist() } catch { /* Keep the in-memory cancellation; the next write persists it. */ }
      this.log('info', 'recovery.cancelled', { ...fields, state: entry.state ?? 'waiting', reason })
    }
    try {
      if (entry.state === 'expired') return
      const hasQuotaStatus = hasQuotaSource
      if (entry.state !== 'sent') {
        const readiness = hasQuotaStatus ? this.quota.readiness : this.readiness
        const ready = readiness ? await readiness(entry) : null
        // A fresh blocked observation always wins, even over a reset date in the past.
        if (ready === false) {
          this.note(`quota:${id}:${entry.pauseAt}:blocked`, 'recovery.waiting-quota', { ...fields, ready: 'blocked' })
          return
        }
        if (ready !== true && readiness) {
          if (hasQuotaStatus) {
            // An unreadable collector is not positive proof, but a trustworthy reset date remains usable.
            if (entry.notBefore === null) {
              this.note(`readiness:${id}:${entry.pauseAt}`, 'recovery.waiting-readiness', { ...fields, ready: 'unknown' })
              return
            }
            if (this.clock() < entry.notBefore) {
              this.note(`reset:${id}:${entry.pauseAt}:${entry.notBefore}`, 'recovery.waiting-reset', { ...fields, notBefore: entry.notBefore })
              return
            }
          } else if (entry.notBefore === null || ready !== null) {
            // The injected generic readiness seam has no provider clock of its own. An absent source or a
            // genuinely unknown read waits; an explicit null with a known reset date may wait for that date.
            this.note(`readiness:${id}:${entry.pauseAt}`, 'recovery.waiting-readiness', { ...fields, ready: 'not-ready' })
            return
          }
        }
        // A trustworthy reset in the past with no status source proceeds; with neither source nor date the
        // bounded ladder already gated this attempt through `nextAt`.
      }
      const verified = await this.verify(entry)
      if (verified.status === 'cancel') { await remove(verified.reason); return }
      if (verified.status === 'running') {
        if (entry.state !== 'sent' && current()) {
          this.entries.set(id, { ...entry, state: 'sent' })
          try { await this.persist() } catch { /* Observed state only. */ }
        }
        return
      }
      if (verified.status === 'hold') {
        this.note(`hold:${id}:${entry.pauseAt}:${verified.reason}`, 'recovery.waiting-hold', { ...fields, reason: verified.reason })
        return
      }
      if (verified.status !== 'ok' || !current() || entry.state === 'sent') return
      // Persist intent before the command: even a crash must not cause an immediate duplicate.
      const attempts = (entry.attempts ?? 0) + 1
      const next = { ...entry, state: 'ambiguous', attempts, nextAt: this.clock() + delay(attempts) }
      this.entries.set(id, next)
      try { await this.persist() } catch {
        // No durable intent means no dispatch: restore the entry and try again on a later pass.
        // Back off before retrying the disk, but never count an intent that was not durable.
        if (this.entries.get(id) === next) this.entries.set(id, { ...entry, nextAt: this.clock() + delay(attempts) })
        this.log('warn', 'recovery.intent-not-durable', { ...fields, attempts })
        return
      }
      this.log('info', 'recovery.resume-intent', { ...fields, state: 'ambiguous', attempts })
      // The archiving, manual pause, replacement, revert or busy session that lands during the write wins:
      // the guard runs once more immediately before the command.
      const again = await this.verify(next)
      if (again.status === 'cancel') { await remove(again.reason, next); return }
      if (again.status !== 'ok') {
        // The user acted during the write: restore the waiting record without counting a command that was
        // never sent, and back off so a transient read failure cannot spin.
        if (this.entries.get(id) === next) this.entries.set(id, { ...entry, nextAt: this.clock() + delay(attempts) })
        try { await this.persist() } catch { /* The guard outcome is in memory. */ }
        if (again.status === 'hold') this.note(`hold:${id}:${entry.pauseAt}:${again.reason}`, 'recovery.waiting-hold', { ...fields, reason: again.reason })
        return
      }
      // The second guard awaits several HTTP reads, and a concurrent event can cancel or replace the record
      // meanwhile. Re-check identity right before the POST so a removed entry is never dispatched.
      if (this.entries.get(id) !== next) return
      if (this.signal?.aborted) return
      try {
        await this.client.resume(id)
      } catch {
        this.log('warn', 'recovery.resume-ambiguous', { ...fields, state: 'ambiguous', attempts })
        /* Reconcile only at a later scheduled check. */
        return
      }
      // Accepted by the server. A failure to record that fact must not turn a confirmed acceptance into an
      // ambiguous retry, so the state is updated first and durability is a separate, best-effort concern.
      if (this.entries.get(id) === next) this.entries.set(id, { ...next, state: 'sent' })
      this.log('info', 'recovery.resume-accepted', { ...fields, state: 'sent', attempts })
      try { await this.persist() } catch {
        this.log('error', 'recovery.durability-failed', { ...fields, state: 'sent' })
      }
    } catch { /* Unknown state cannot authorize a command. */ }
    finally { this.locks.delete(id) }
  }
}
