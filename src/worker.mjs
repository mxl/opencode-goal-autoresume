import { spawn, spawnSync } from 'node:child_process'
import { mkdir, open } from 'node:fs/promises'
import { constants } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { OpenCode } from './opencode.mjs'
import { createQuotaReadiness } from './quota-source.mjs'
import { Recovery } from './recovery.mjs'
import { createReviewerEvidence } from './reviewer.mjs'
import { createStore } from './store.mjs'

const silent = () => {}
const LOCKF = '/usr/bin/lockf'

/**
 * Secret-free operational logger. Callers pass only closed event names and numeric/identifier
 * fields; prompts, objectives, provider bodies, headers and credentials never belong here.
 */
export function createLogger({ write = line => console.log(line), writeError = line => console.error(line) } = {}) {
  return (level, event, fields = {}) => {
    const line = JSON.stringify({ time: new Date().toISOString(), level, event, ...fields })
    if (level === 'error') writeError(line)
    else write(line)
  }
}

/**
 * Bind the recovery object to the client that is actually in use. Reviewer evidence is rebuilt
 * for every connection so a reconnect cannot keep querying the old port or instance.
 */
export function attachClient(recovery, { client, evidence }) {
  recovery.client = client
  if (!evidence) recovery.evidence = createReviewerEvidence({ client })
  return recovery
}

/**
 * Single-owner lease across processes. Darwin's `/usr/bin/lockf -k -t 0` takes a BSD kernel lock on a
 * private file and keeps the file; the lock is released by the kernel when the holder exits, so no
 * stale file or unlock step can wedge or double-run. The lease lives under the shared OpenCode state
 * root, not the queue override, so two workers with different `--state` still exclude each other.
 */
export function leasePath({ stateHome = process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state') } = {}) {
  return join(stateHome, 'opencode-goal-autoresume', 'worker.lock')
}

/**
 * Acquire the lease by spawning a holder that owns it for as long as it keeps stdin open. Readiness is
 * only reported after the holder prints its marker, so dispatch never starts on an ambiguous acquisition.
 * Resolves `{ release, child }` or `{ unavailable: reason }`.
 */
export async function acquireLease({ file = leasePath(), lockf = LOCKF } = {}) {
  try { await mkdir(dirname(file), { recursive: true, mode: 0o700 }) } catch { /* reported below */ }
  try {
    const directory = await open(dirname(file), constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const stat = await directory.stat()
      if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error('Unsafe lease directory')
    } finally { await directory.close() }
  } catch { return { unavailable: 'unsafe-lease-directory' } }
  const child = spawn(lockf, ['-s', '-k', '-t', '0', file, '/bin/sh', '-c', 'printf "locked\\n"; cat >/dev/null'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  child.stdin.on('error', () => {})
  const ready = await new Promise(resolve => {
    let settled = false
    const finish = value => { if (!settled) { settled = true; resolve(value) } }
    child.stdout.once('data', chunk => finish(String(chunk).includes('locked') ? { ok: true } : { ok: false, reason: 'unexpected-lease-output' }))
    child.once('error', () => finish({ ok: false, reason: 'lease-spawn-failed' }))
    child.once('exit', code => finish({ ok: false, reason: code === 75 ? 'lease-held' : 'lease-exit' }))
    setTimeout(() => finish({ ok: false, reason: 'lease-timeout' }), 5_000).unref?.()
  })
  if (!ready.ok) {
    try { child.kill('SIGKILL') } catch { /* already gone */ }
    return { unavailable: ready.reason, stderr: stderr ? 'lease stderr present' : '' }
  }
  let released = false, lost = false
  const listeners = new Set()
  const notifyLost = () => { if (!released) { lost = true; for (const listener of listeners) listener() } }
  child.once('exit', notifyLost)
  child.once('error', notifyLost)
  const onLost = listener => { listeners.add(listener); if (lost) listener() }
  const release = () => {
    if (released) return
    released = true
    try { child.stdin.end() } catch { /* already closed */ }
  }
  // A parent death closes the pipe, the holder sees EOF and exits, and the kernel drops the lock.
  child.unref()
  child.stdout.resume()
  return { release, child, onLost }
}

/**
 * One periodic loop. A light dispatch pass runs every `interval`; the historical catch-up (a full
 * paginated scan that can be long) runs on its own slower cadence, so a healthy event stream never
 * waits behind it and a reconnect replay does not trigger a scan on every timer tick.
 */
export async function runWorker({ client, recovery, signal, interval = 30_000, catchUpInterval = 300_000, reconcile = true, log = silent }) {
  let running = false
  let checking = false
  let lastCatchUp = Infinity
  // A light dispatch pass never waits for the full crawl: the crawl is slow and optional, while a ready
  // goal must launch on the same tick regardless. Both use per-session locks and serialize their writes.
  const tick = async () => {
    if (running || signal?.aborted) return
    running = true
    try { await recovery.check() } catch { log('error', 'worker.check-failed') } finally { running = false }
  }
  const catchUp = async () => {
    if (!reconcile || checking || signal?.aborted) return
    checking = true
    try { await recovery.reconcile(); lastCatchUp = Date.now() } catch { log('error', 'worker.reconcile-failed') } finally { checking = false }
  }
  log('info', 'worker.started', { interval })
  let tickTask = tick(), catchUpTask = catchUp()
  const timer = setInterval(() => { if (!running) tickTask = tick() }, interval)
  const catchUpTimer = reconcile ? setInterval(() => { if (!checking) catchUpTask = catchUp() }, catchUpInterval) : undefined
  catchUpTimer?.unref?.()
  try {
    for await (const event of client.events({ signal })) {
      if (signal?.aborted) break
      await recovery.event(event)
    }
  } finally {
    clearInterval(timer)
    if (catchUpTimer) clearInterval(catchUpTimer)
    // Drain the startup/interval tasks before releasing the process lease.
    await Promise.allSettled([tickTask, catchUpTask])
    await recovery.settle?.().catch(() => {})
    log('info', 'worker.stopped', { caughtUpAt: Number.isFinite(lastCatchUp) ? lastCatchUp : null })
  }
}

/**
 * Long-lived process that follows the shared local OpenCode service. Reconnect creates a fresh
 * client and evidence reader; the durable queue is seeded from disk on first initialization.
 */
export async function main({ signal, discover = OpenCode.discover, lease = true, leaseFactory = acquireLease, ...options } = {}) {
  const log = options.log ?? createLogger()
  let holder
  if (lease) {
    holder = await leaseFactory({ file: options.leaseFile })
    if (holder.unavailable) {
      // Another live instance owning the queue is normal. Anything else is a real error, not a reason to
      // run without mutual exclusion.
      if (holder.unavailable === 'lease-held') log('info', 'worker.already-running', { reason: holder.unavailable })
      else log('error', 'worker.lease-unavailable', { reason: holder.unavailable })
      return { reason: holder.unavailable }
    }
  }
  const leaseController = new AbortController()
  let leaseLost = false
  holder?.onLost(() => { leaseLost = true; leaseController.abort(); log('error', 'worker.lease-lost') })
  const runSignal = signal ? AbortSignal.any([signal, leaseController.signal]) : leaseController.signal
  try {
    const store = options.store ?? await createStore(options.stateDirectory)
    let recovery, initialized
    const initialize = async () => {
      initialized ??= (async () => {
        const client = await discover()
        const quota = options.quota ?? await createQuotaReadiness({
          usagePath: options.usagePath,
          clock: options.clock,
          timeoutMs: options.quotaTimeoutMs,
        })
        return new Recovery({
          ...options,
          signal: runSignal,
          log,
          client,
          quota,
          evidence: options.evidence ?? createReviewerEvidence({ client }),
          seed: await store.read(),
          write: entries => store.write(entries),
        })
      })()
      return initialized
    }
    let connected = false
    while (!runSignal.aborted) {
      try {
        if (recovery) {
          attachClient(recovery, { client: await discover(), evidence: options.evidence })
          log('info', 'worker.reconnected')
        } else {
          recovery = await initialize()
        }
        if (runSignal.aborted) break
        connected = true
        await runWorker({ client: recovery.client, recovery, signal: runSignal, interval: options.interval, catchUpInterval: options.catchUpInterval, log })
      } catch {
        if (!recovery) initialized = undefined
        if (!runSignal.aborted) log('error', 'worker.open-code-unavailable')
      }
      if (!runSignal.aborted) {
        await delay(options.reconnectDelay ?? 5000, undefined, { signal: runSignal }).catch(() => {})
      }
    }
    return { connected, ...(leaseLost ? { done: false, reason: 'lease-lost' } : {}) }
  } finally {
    holder?.release?.()
  }
}

/**
 * Small explicit CLI surface for launchd and manual runs. Unknown flags fail closed instead of
 * silently running against the wrong store or usage source.
 */
export function parseOptions(argv = []) {
  const options = {}
  const flags = new Set(['--usage', '--state', '--interval', '--quota-timeout', '--catch-up-interval'])
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index]
    if (!flags.has(flag)) throw new Error(`Unknown option: ${flag}`)
    const value = argv[++index]
    if (value === undefined) throw new Error(`Missing value for ${flag}`)
    if (flag === '--usage') options.usagePath = value
    else if (flag === '--state') options.stateDirectory = value
    else if (flag === '--interval') options.interval = Number(value)
    else if (flag === '--quota-timeout') options.quotaTimeoutMs = Number(value)
    else if (flag === '--catch-up-interval') options.catchUpInterval = Number(value)
  }
  const numeric = { interval: '--interval', quotaTimeoutMs: '--quota-timeout', catchUpInterval: '--catch-up-interval' }
  for (const [name, flag] of Object.entries(numeric)) {
    if (options[name] !== undefined && !(Number.isFinite(options[name]) && options[name] > 0)) throw new Error(`Invalid ${flag}`)
  }
  return options
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let options
  try {
    options = parseOptions(process.argv.slice(2))
  } catch {
    console.error('Invalid arguments')
    process.exitCode = 2
  }
  if (options) {
    const controller = new AbortController()
    process.once('SIGINT', () => controller.abort())
    process.once('SIGTERM', () => controller.abort())
    const result = await main({ signal: controller.signal, ...options })
    // A second manual run or a launchd start while another worker owns the queue is a clean no-op;
    // any other lease failure is reported as an error instead of running unprotected.
    if (result?.reason && result.reason !== 'lease-held') process.exitCode = 1
  }
}
