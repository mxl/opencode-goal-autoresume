import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { OpenCode } from './opencode.mjs'
import { Recovery } from './recovery.mjs'

// No service is started, stopped or configured by this process.
export async function runWorker({ client, recovery, signal, interval = 30_000 }) {
  await recovery.check()
  const timer = setInterval(() => { void recovery.check().catch(() => {}) }, interval)
  try {
    for await (const event of client.events({ signal })) {
      if (signal?.aborted) break
      await recovery.event(event)
    }
  } finally { clearInterval(timer) }
}

export async function main({ signal } = {}) {
  // Keep the queue in memory across service disconnections. Durable state is a later ticket.
  let recovery
  while (!signal?.aborted) {
    try {
      const client = await OpenCode.discover()
      if (recovery) recovery.client = client
      else recovery = new Recovery({ client })
      await runWorker({ client, recovery, signal })
    } catch {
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
