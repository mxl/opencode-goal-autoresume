import { classify as defaultClassifier } from './quota.mjs'

const WINDOW = 30_000, DAY7 = 7 * 86400_000
const delays = [15, 30, 60, 120, 240].map(n => n * 60_000)
const delay = n => delays[Math.min(n, delays.length - 1)]

export class Recovery {
  constructor({ client, classifier = defaultClassifier, evidence, readiness, quota, clock = Date.now, seed = [], write = async () => {} }) {
    Object.assign(this, { client, classifier, evidence, readiness, quota, clock, write })
    this.entries = new Map(seed.map(e => [e.sessionID, { ...e }]))
    this.failures = new Map(); this.locks = new Set(); this.writes = Promise.resolve()
  }
  async persist() {
    const snapshot = [...this.entries.values()].map(e => ({ ...e }))
    const next = this.writes.catch(() => {}).then(() => this.write(snapshot))
    this.writes = next
    await next
  }
  async event(event) {
    const id = event?.data?.sessionID
    if (!id) return
    if (event.type === 'session.execution.failed') this.failures.set(id, event)
    if (event.type === 'session.execution.failed' || event.type === 'rpc.opencode.goal.changed') await this.match(id)
  }
  correlates(failure, goal) {
    const message = failure.data?.error?.message
    return typeof message === 'string' && goal.reason === `The session failed: ${message}` && Number.isFinite(failure.created) && Number.isFinite(goal.updatedAt) && Math.abs(goal.updatedAt - failure.created) <= WINDOW
  }
  async match(id, historical = false) {
    try {
      const session = await this.client.session(id)
      const directory = session?.location?.directory
      if (session?.id !== id || !directory || !session.time || session.time.archived != null) return
      const goal = await this.client.goal(id, directory)
      if (!goal || goal.status !== 'paused') return
      let failure = this.failures.get(id), messages
      if (historical && !failure) {
        messages = await this.client.messages(id)
        const candidates = messages?.data ?? []
        for (const msg of [...candidates.filter(m => m.type === 'assistant'), ...candidates.filter(m => m.type === 'idle' && m.outcome === 'failed')]) {
          const created = msg.type === 'assistant' ? msg.time?.completed : msg.time?.created
          const candidate = { type: 'session.execution.failed', created, data: { sessionID: id, error: msg.error } }
          if (this.correlates(candidate, goal)) { failure = candidate; break }
        }
      }
      let signal
      if (failure && this.correlates(failure, goal)) {
        messages ??= await this.client.messages?.(id).catch(() => undefined)
        signal = await this.classifier(failure, { session, goal, messages })
      }
      if (!signal && this.evidence) signal = await this.evidence({ session, goal })
      if (!signal || !(signal.notBefore === null || Number.isFinite(signal.notBefore))) return
      const previous = this.entries.get(id)
      if (previous?.goalID === goal.id && previous.pauseAt === goal.updatedAt) return
      const same = previous?.goalID === goal.id
      const now = this.clock()
      const start = same ? previous.seriesAt : now
      const attempts = same ? previous.attempts ?? 0 : 0
      const nextAt = signal.notBefore ?? (this.quota?.supported(signal.source) ? now : now + delay(attempts))
      this.entries.set(id, { sessionID: id, goalID: goal.id, pauseAt: goal.updatedAt, directory, notBefore: signal.notBefore, ...(signal.source === 'codex' || signal.source === 'go' ? { source: signal.source } : {}), seriesAt: start ?? now, attempts, nextAt, state: 'waiting' })
      this.failures.delete(id)
      await this.persist()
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
  async check() { await Promise.all([...this.entries.values()].map(e => this.checkEntry(e))) }
  async checkEntry(entry) {
    const id = entry.sessionID
    if (this.locks.has(id) || this.clock() < (entry.nextAt ?? entry.notBefore ?? 0)) return
    this.locks.add(id)
    const current = () => this.entries.get(id) === entry
    const remove = async () => { if (current()) { this.entries.delete(id); await this.persist() } }
    try {
      const hasQuotaStatus = this.quota?.supported(entry.source)
      if (!hasQuotaStatus && entry.notBefore === null && this.clock() >= (entry.seriesAt ?? this.clock()) + DAY7 && entry.state !== 'sent') return
      if (entry.state !== 'sent') {
        const readiness = hasQuotaStatus ? this.quota.readiness : this.readiness
        const ready = readiness ? await readiness(entry) : null
        if (hasQuotaStatus && ready !== true) return
        if (ready === false || (this.readiness && ready !== true && (entry.notBefore === null || ready !== null))) return
        if (ready !== true && entry.notBefore !== null && this.clock() < entry.notBefore) return
      }
      const session = await this.client.session(id)
      if (!session || session.id !== id || !session.time || !session.location?.directory) return
      if (session.time.archived != null || session.location.directory !== entry.directory) { await remove(); return }
      const goal = await this.client.goal(id, session.location.directory)
      if (!goal || goal.id !== entry.goalID || goal.status !== 'paused' || goal.updatedAt !== entry.pauseAt) {
        if (entry.state !== 'sent' || !goal || goal.id !== entry.goalID || ['complete', 'cancelled'].includes(goal.status)) await remove()
        return
      }
      const active = await this.client.active()
      if (!active || typeof active !== 'object' || Array.isArray(active) || active[id] || !current() || entry.state === 'sent') return
      // Persist intent before the command: even a crash must not cause an immediate duplicate.
      const attempts = (entry.attempts ?? 0) + 1
      const next = { ...entry, state: 'ambiguous', attempts, nextAt: this.clock() + delay(attempts) }
      this.entries.set(id, next); await this.persist()
      try {
        await this.client.resume(id)
        if (this.entries.get(id) === next) { this.entries.set(id, { ...next, state: 'sent' }); await this.persist() }
      } catch { /* Reconcile only at a later scheduled check. */ }
    } catch { /* Unknown state cannot authorize a command. */ }
    finally { this.locks.delete(id) }
  }
}
