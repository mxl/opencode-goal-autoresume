import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { acquireLease, attachClient, leasePath, parseOptions, runWorker } from '../src/worker.mjs'
import { REVIEWER_PAUSE_REASON } from '../src/reviewer.mjs'

async function tempdir(prefix) { return mkdtemp(join(tmpdir(), prefix)) }

test('worker consumes event stream and checks the queue', async () => {
  const controller = new AbortController()
  const seen = []
  const client = { async *events() { yield { type: 'x' }; controller.abort() } }
  const recovery = { async event(event) { seen.push(event.type) }, async check() { seen.push('check') }, async reconcile() { seen.push('reconcile') } }
  await runWorker({ client, recovery, signal: controller.signal, interval: 100000, catchUpInterval: 100000 })
  assert.deepEqual(seen, ['check', 'reconcile', 'x'])
})

test('periodic dispatch ticks do not repeat the historical crawl', async () => {
  const controller = new AbortController()
  let checks = 0, crawls = 0
  const recovery = {
    async check() { checks++ },
    async reconcile() { crawls++ },
    async event() {},
  }
  const client = { async *events() { await delay(120); controller.abort() } }
  await runWorker({ client, recovery, signal: controller.signal, interval: 20, catchUpInterval: 10_000 })
  assert.ok(checks >= 3, `dispatch ticks ${checks}`)
  assert.equal(crawls, 1, 'the full catch-up stays on its own slower cadence')
})

test('a shutdown lets an in-flight durable write settle', async () => {
  const controller = new AbortController()
  let settled = false
  const recovery = {
    async check() { await delay(30).then(() => { settled = true }) },
    async reconcile() {},
    async event() {},
    async settle() { while (!settled) await delay(5) },
  }
  const client = { async *events() { await delay(10); controller.abort() } }
  await runWorker({ client, recovery, signal: controller.signal, interval: 10_000, catchUpInterval: 10_000 })
  assert.equal(settled, true)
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

test('the single-owner lease excludes a second process and is released on holder exit', { skip: process.platform !== 'darwin' }, async () => {
  const dir = await tempdir('goal-lease-')
  const file = join(dir, 'worker.lock')
  try {
    const first = await acquireLease({ file })
    assert.ok(first.release, first.unavailable)
    const second = await acquireLease({ file })
    assert.equal(second.unavailable, 'lease-held')
    first.release()
    // The kernel drops the lock at holder exit; a later acquisition succeeds without any stale-file step.
    let third
    for (let attempt = 0; attempt < 50; attempt++) {
      third = await acquireLease({ file })
      if (third.release) break
      await delay(20)
    }
    assert.ok(third?.release, third?.unavailable)
    third.release()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an unsafe lease directory is refused instead of silently allowing a second owner', { skip: process.platform !== 'darwin' }, async () => {
  const dir = await tempdir('goal-lease-unsafe-')
  try {
    const { chmod } = await import('node:fs/promises')
    await chmod(dir, 0o755)
    const holder = await acquireLease({ file: join(dir, 'worker.lock') })
    assert.equal(holder.unavailable, 'unsafe-lease-directory')
  } finally {
    const { chmod } = await import('node:fs/promises')
    await chmod(dir, 0o700)
    await rm(dir, { recursive: true, force: true })
  }
})

test('the lease lives under the shared state root, not the queue override', () => {
  assert.equal(leasePath({ stateHome: '/state' }), join('/state', 'opencode-goal-autoresume', 'worker.lock'))
})

test('a real worker process refuses to start when the lease is held', { skip: process.platform !== 'darwin' }, async () => {
  const dir = await tempdir('goal-lease-cli-')
  const file = leasePath({ stateHome: dir })
  const held = await acquireLease({ file })
  try {
    const child = spawn(process.execPath, [join(import.meta.dirname, '..', 'src', 'worker.mjs'), '--state', join(dir, 'state')], {
      env: { ...process.env, XDG_STATE_HOME: dir },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', chunk => { out += chunk })
    const [code] = await Promise.race([once(child, 'exit'), delay(10_000).then(() => { child.kill('SIGKILL'); return [null] })])
    assert.equal(code, 0, 'a duplicate run is a clean no-op, not a crash')
    assert.match(out, /"event":"worker\.already-running"/)
    assert.doesNotMatch(out, /password|token|objective/i)
  } finally {
    held?.release?.()
    await rm(dir, { recursive: true, force: true })
  }
})

test('CLI options are explicit and fail closed', () => {
  assert.deepEqual(parseOptions(['--usage', '/u', '--state', '/s', '--interval', '150', '--quota-timeout', '10', '--catch-up-interval', '900']), {
    usagePath: '/u', stateDirectory: '/s', interval: 150, quotaTimeoutMs: 10, catchUpInterval: 900,
  })
  assert.throws(() => parseOptions(['--interval', '0']), /Invalid --interval/)
  assert.throws(() => parseOptions(['--catch-up-interval', 'soon']), /Invalid --catch-up-interval/)
  assert.throws(() => parseOptions(['--usage']), /Missing value/)
  assert.throws(() => parseOptions(['--unknown']), /Unknown option/)
})
