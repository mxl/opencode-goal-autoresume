import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runWorker } from '../src/worker.mjs'

test('worker consumes event stream and checks the queue', async () => {
  const controller = new AbortController()
  const seen = []
  const client = { async *events() { yield { type: 'x' }; controller.abort() } }
  const recovery = { async event(event) { seen.push(event.type) }, async check() { seen.push('check') } }
  await runWorker({ client, recovery, signal: controller.signal, interval: 100000 })
  assert.deepEqual(seen, ['check', 'x'])
})
