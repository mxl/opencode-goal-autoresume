import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const MAX_AGE = 120_000
const DEFAULT_TIMEOUT = 2_000
// Statuses the sibling collectors display for an account that cannot serve right now. Anything else that is
// not a plainly healthy label is treated as unknown rather than positive proof.
const UNUSABLE_STATUS = /error|unavailable|invalid|expired|revoked|disabled|unauthori[sz]ed|deactivated|suspended|missing|not.?found|fail/i
const HEALTHY_STATUS = /^(?:$|ok|active|ready|available|valid|connected|live|enabled|healthy)$/i

const usableStatus = status => {
  if (typeof status !== 'string' || HEALTHY_STATUS.test(status.trim())) return true
  if (UNUSABLE_STATUS.test(status)) return false
  return null
}

// Load only from an explicitly trusted absolute path, never from cwd or package resolution.
export async function createQuotaReadiness({ usagePath = join(homedir(), 'projects/opencode-usage'), config, collectors, clock = Date.now, maxAge = MAX_AGE, timeoutMs = DEFAULT_TIMEOUT } = {}) {
  if (!collectors) {
    try {
      if (!isAbsolute(usagePath)) throw new Error('Invalid usage path')
      const [{ loadConfig }, { createCollectors }] = await Promise.all([
        import(pathToFileURL(join(usagePath, 'config.js')).href),
        import(pathToFileURL(join(usagePath, 'collectors.js')).href),
      ])
      const loaded = loadConfig()
      if (loaded.error) return { readiness: async () => null, supported: () => false }
      config = loaded.config
      collectors = createCollectors(config)
    } catch { return { readiness: async () => null, supported: () => false } }
  }
  const supported = source => source === 'go' ? config?.opencodeGo?.enabled === true : source === 'codex' ? config?.cliproxyapi?.enabled === true : false
  // A ready batch can hold many goals on one shared pool, so concurrent reads of the same source share one
  // in-flight collector request. The observation is dropped as soon as it settles, so a later reset is re-read.
  const inflight = new Map()
  const observe = source => {
    const pending = inflight.get(source)
    if (pending) return pending
    const started = clock()
    const request = withTimeout(() => source === 'go' ? collectors.fetchGo() : collectors.fetchClipProxy(), timeoutMs)
      .then(result => ({ result, started, now: clock() }))
      .finally(() => inflight.delete(source))
    inflight.set(source, request)
    return request
  }
  async function readiness({ source } = {}) {
    if (!supported(source)) return null
    try {
      const { result, started, now } = await observe(source)
      if (!Number.isFinite(started) || !Number.isFinite(now) || now < started || now - started > maxAge || !result?.ok) return null
      if (source === 'go') {
        const windows = [result.rolling, result.weekly, result.monthly]
        if (windows.some(w => w?.limited === true || (Number.isFinite(w?.left) && w.left <= 0))) return false
        if (windows.some(w => !w || w.limited !== false || !Number.isFinite(w.left) || w.left > 100)) return null
        return true
      }
      if (!Array.isArray(result.accounts) || !result.accounts.length) return null
      let unknown = false
      for (const a of result.accounts) {
        if (a.disabled || a.blocked || a.cooldowns > 0) continue
        const status = usableStatus(a.status)
        if (status === null) { unknown = true; continue }
        if (status === false) continue
        const observed = Date.parse(a.observedAt)
        if (a.source !== 'live' || !Number.isFinite(observed) || observed > now || now - observed > maxAge || a.quotaError) { unknown = true; continue }
        if (a.usageLimited === true) continue
        if (a.usageLimited !== false || !Array.isArray(a.windows) || !a.windows.length || a.windows.some(w => !Number.isFinite(w.left) || w.left < 0 || w.left > 100)) { unknown = true; continue }
        if (a.windows.every(w => w.left > 0)) return true
      }
      return unknown ? null : false
    } catch { return null }
  }
  return { readiness, supported }
}

// A hung or slow collector must not hold every recovery check; the caller treats it as unknown.
function withTimeout(run, timeoutMs) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Collector timeout')), timeoutMs)
  })
  return Promise.race([Promise.resolve().then(run), timeout]).finally(() => clearTimeout(timer))
}
