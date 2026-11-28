import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { OpenCode } from './opencode.mjs'
import { createQuotaReadiness } from './quota-source.mjs'
import { Recovery } from './recovery.mjs'
import { createReviewerEvidence } from './reviewer.mjs'
import { createStore } from './store.mjs'

const silent = () => {}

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

// No service is started, stopped or configured by this process.
export async function runWorker({ client, recovery, signal, interval = 30_000, log = silent }) {
  let running = false
  const tick = async () => {
    if (running) return
    running = true
    try { await recovery.check() } catch { log('error', 'worker.check-failed') } finally { running = false }
  }
  log('info', 'worker.started', { interval })
  await tick()
  const timer = setInterval(tick, interval)
  try {
    for await (const event of client.events({ signal })) {
      if (signal?.aborted) break
      await recovery.event(event)
    }
  } finally {
    clearInterval(timer)
    log('info', 'worker.stopped')
  }
}

/**
 * Long-lived process that follows the shared local OpenCode service. Reconnect creates a fresh
 * client and evidence reader; the durable queue is seeded from disk on first initialization.
 */
export async function main({ signal, discover = OpenCode.discover, ...options } = {}) {
  const log = options.log ?? createLogger()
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
  while (!signal?.aborted) {
    try {
      if (recovery) {
        attachClient(recovery, { client: await discover(), evidence: options.evidence })
        log('info', 'worker.reconnected')
      } else {
        recovery = await initialize()
      }
      await recovery.reconcile().catch(() => {})
      await runWorker({ client: recovery.client, recovery, signal, interval: options.interval, log })
    } catch {
      if (!recovery) initialized = undefined
      if (!signal?.aborted) log('error', 'worker.open-code-unavailable')
    }
    if (!signal?.aborted) {
      await delay(options.reconnectDelay ?? 5000, undefined, { signal }).catch(() => {})
    }
  }
}

/**
 * Small explicit CLI surface for launchd and manual runs. Unknown flags fail closed instead of
 * silently running against the wrong store or usage source.
 */
export function parseOptions(argv = []) {
  const options = {}
  const flags = new Set(['--usage', '--state', '--interval', '--quota-timeout'])
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index]
    if (!flags.has(flag)) throw new Error(`Unknown option: ${flag}`)
    const value = argv[++index]
    if (value === undefined) throw new Error(`Missing value for ${flag}`)
    if (flag === '--usage') options.usagePath = value
    else if (flag === '--state') options.stateDirectory = value
    else if (flag === '--interval') options.interval = Number(value)
    else if (flag === '--quota-timeout') options.quotaTimeoutMs = Number(value)
  }
  if (options.interval !== undefined && !(Number.isFinite(options.interval) && options.interval > 0)) {
    throw new Error('Invalid --interval')
  }
  if (options.quotaTimeoutMs !== undefined && !(Number.isFinite(options.quotaTimeoutMs) && options.quotaTimeoutMs > 0)) {
    throw new Error('Invalid --quota-timeout')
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
    await main({ signal: controller.signal, ...options })
  }
}
