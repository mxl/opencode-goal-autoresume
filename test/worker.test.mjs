import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runWorker, attachClient, parseOptions } from '../src/worker.mjs'
import { REVIEWER_PAUSE_REASON } from '../src/reviewer.mjs'

test('worker consumes event stream and checks the queue', async () => {
  const controller = new AbortController()
  const seen = []
  const client = { async *events() { yield { type: 'x' }; controller.abort() } }
  const recovery = { async event(event) { seen.push(event.type) }, async check() { seen.push('check') } }
  await runWorker({ client, recovery, signal: controller.signal, interval: 100000 })
  assert.deepEqual(seen, ['check', 'x'])
})

test('reconnect rebinds reviewer evidence to the current client', async () => {
  const requests = []
  const make = id => ({
    async request(path, { body }) {
      requests.push({ id, path, sessionID: body.input.sessionID })
      return { output: { goalID: 'g1', pauseAt: 10, notBefore: 20, observedAt: 10 } }
    },
  })
  const recovery = {}
  attachClient(recovery, { client: make('first') })
  const session = { id: 's1', location: { directory: '/work' } }
  const goal = { id: 'g1', status: 'paused', updatedAt: 10, reason: REVIEWER_PAUSE_REASON }
  assert.deepEqual(await recovery.evidence({ session, goal }), { notBefore: 20 })
  attachClient(recovery, { client: make('second') })
  assert.deepEqual(await recovery.evidence({ session, goal }), { notBefore: 20 })
  assert.deepEqual(requests.map(item => item.id), ['first', 'second'])
})

test('CLI options are explicit and fail closed', () => {
  assert.deepEqual(parseOptions(['--usage', '/u', '--state', '/s', '--interval', '150', '--quota-timeout', '10']), {
    usagePath: '/u', stateDirectory: '/s', interval: 150, quotaTimeoutMs: 10,
  })
  assert.throws(() => parseOptions(['--interval', '0']), /Invalid --interval/)
  assert.throws(() => parseOptions(['--usage']), /Missing value/)
  assert.throws(() => parseOptions(['--unknown']), /Unknown option/)
})
