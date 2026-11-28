import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { OpenCode } from './opencode.mjs'
import { createQuotaReadiness } from './quota-source.mjs'
import { Recovery } from './recovery.mjs'
import { createStore } from './store.mjs'

// No service is started, stopped or configured by this process.
export async function runWorker({ client, recovery, signal, interval = 30_000 }) {
  let running = false
  const tick = async () => {
    if (running) return
    running = true
    try { await recovery.reconcile?.(); await recovery.check() } catch {} finally { running = false }
  }
  await tick()
  const timer = setInterval(tick, interval)
  try {
    for await (const event of client.events({ signal })) {
      if (signal?.aborted) break
      await recovery.event(event)
    }
  } finally { clearInterval(timer) }
}

export async function main({ signal, ...options } = {}) {
  const store = options.store ?? await createStore()
  let recovery, initialized
  const initialize = async () => {
    initialized ??= (async () => {
      const client = await OpenCode.discover()
      const quota = options.quota ?? await createQuotaReadiness({ clock: options.clock })
      return new Recovery({ ...options, client, quota, seed: await store.read(), write: entries => store.write(entries) })
    })()
    return initialized
  }
  while (!signal?.aborted) {
    try {
      if (recovery) recovery.client = await OpenCode.discover()
      else recovery = await initialize()
      await recovery.reconcile().catch(() => {})
      await runWorker({ client: recovery.client, recovery, signal })
    } catch {
      if (!recovery) initialized = undefined
      if (!signal?.aborted) console.error('OpenCode unavailable; reconnecting')
    }
    if (!signal?.aborted) await delay(5000, undefined, { signal }).catch(() => {})
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const controller = new AbortController()
  process.once('SIGINT', () => controller.abort())
  process.once('SIGTERM', () => controller.abort())
  await main({ signal: controller.signal })
}
