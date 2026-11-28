import { classify as defaultClassifier } from './quota.mjs'

const CORRELATION_WINDOW_MS = 30_000

// Entries hold only identifiers, the paused goal revision and normalized quota metadata.
export class Recovery {
  constructor({ client, classifier = defaultClassifier, evidence, readiness, clock = Date.now, seed = [], write = async () => {} }) {
    Object.assign(this, { client, classifier, evidence, readiness, clock, write })
    this.entries = new Map(seed.map(entry => [entry.sessionID, { ...entry }]))
    this.failures = new Map()
    this.locks = new Set()
  }
  async persist() { await this.write([...this.entries.values()].map(entry => ({ ...entry }))) }
  async event(event) {
    const id = event?.data?.sessionID
    if (!id) return
    if (event.type === 'session.execution.failed') this.failures.set(id, event)
    if (event.type === 'session.execution.failed' || event.type === 'rpc.opencode.goal.changed') await this.match(id)
  }
  async match(id) {
    const failure = this.failures.get(id)
    try {
      const session = await this.client.session(id)
      const directory = session?.location?.directory
      if (!directory) return
      const goal = await this.client.goal(id, directory)
      if (!goal || goal.status !== 'paused') return
      let signal
      const correlated = failure && this.correlates(failure, goal)
      if (correlated) {
        const messages = await this.client.messages?.(id).catch(() => undefined)
        signal = await this.classifier(failure, { session, goal, messages })
      }
      if (!signal && this.evidence) signal = await this.evidence({ session, goal })
      if (!signal || !Number.isFinite(signal.notBefore)) return
      const previous = this.entries.get(id)
      if (previous?.goalID === goal.id && previous.pauseAt === goal.updatedAt) return
      this.entries.set(id, { sessionID: id, goalID: goal.id, pauseAt: goal.updatedAt, directory, notBefore: signal.notBefore, ...(signal.source ? { source: signal.source } : {}) })
      this.failures.delete(id)
      await this.persist()
    } catch { /* Unavailable state never authorizes a resume. */ }
  }
  // The goal plugin copies the exact terminal error message into its pause reason.
  correlates(failure, goal) {
    const message = failure.data?.error?.message
    return typeof message === 'string' && goal.reason === `The session failed: ${message}` &&
      Number.isFinite(failure.created) && Number.isFinite(goal.updatedAt) &&
      goal.updatedAt >= failure.created && goal.updatedAt - failure.created <= CORRELATION_WINDOW_MS
  }
  async check() {
    await Promise.all([...this.entries.values()].map(entry => this.checkEntry(entry)))
  }
  async checkEntry(entry) {
    const id = entry.sessionID
    if (this.locks.has(id) || this.clock() < entry.notBefore) return
    this.locks.add(id)
    try {
      if (this.readiness && await this.readiness(entry) !== true) return
      const session = await this.client.session(id)
      const goal = await this.client.goal(id, session?.location?.directory)
      const active = await this.client.active()
      if (!session || session.id !== id || session.time?.archived != null || session.location?.directory !== entry.directory ||
          !goal || goal.id !== entry.goalID || goal.status !== 'paused' || goal.updatedAt !== entry.pauseAt) {
        this.entries.delete(id)
        await this.persist()
        return
      }
      if (!active || typeof active !== 'object' || Array.isArray(active) || active[id]) return
      // V2 cannot make the command conditional on the goal revision; serialization and the read above narrow the race.
      await this.client.resume(id)
      this.entries.delete(id)
      await this.persist()
    } catch { /* A later check repeats after fresh reads; a timeout never causes an immediate retry. */ }
    finally { this.locks.delete(id) }
  }
}
