import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OpenCode } from '../src/opencode.mjs'
import { createQuotaReadiness } from '../src/quota-source.mjs'
import { Recovery } from '../src/recovery.mjs'

// A local V2-shaped service: auth, registered discovery, goal RPC, active map, command and SSE.
async function service({ error, retryAfterMs, pausedAt, goalID = 'g1' }) {
  const state = {
    goal: { id: goalID, objective: 'ship', status: 'active', updatedAt: pausedAt - 1 },
    active: {}, commands: [], events: [], listeners: new Set(), auth: 'Basic ' + Buffer.from('opencode:pw').toString('base64'),
  }
  const send = event => { state.events.push(event); for (const listener of state.listeners) listener(event) }
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== state.auth) { res.writeHead(401).end(); return }
    const url = new URL(req.url, 'http://local')
    const body = await new Promise(resolve => { let text = ''; req.on('data', chunk => { text += chunk }); req.on('end', () => resolve(text ? JSON.parse(text) : undefined)) })
    const json = value => { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value)) }
    if (url.pathname === '/api/info') return json({ version: '2.4.2', pid: process.pid })
    if (url.pathname === '/api/event') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"type":"server.connected","data":{}}\n\n')
      state.listeners.add(event => res.write(`data: ${JSON.stringify(event)}\n\n`))
      req.on('close', () => state.listeners.clear())
      return
    }
    if (url.pathname === '/api/rpc/opencode.goal/get') {
      if (url.searchParams.get('location[directory]') !== '/work') return res.writeHead(400).end()
      return json({ output: state.goal })
    }
    if (url.pathname === '/api/session/active') return json({ data: state.active })
    if (url.pathname.startsWith('/api/session/') && url.pathname.endsWith('/command')) {
      state.commands.push(body)
      state.active = {}
      state.goal = { ...state.goal, status: 'active', updatedAt: pausedAt + 1 }
      return res.writeHead(204).end()
    }
    if (url.pathname === '/api/session/s1/message') return json({ data: [{ type: 'assistant', model: { providerID: 'p', id: 'actual', variant: 'x' } }] })
    if (url.pathname === '/api/session/s1') return json({ data: { id: 's1', location: { directory: '/work' }, time: {} } })
    res.writeHead(404).end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}`
  const trigger = () => {
    // A bare 429 or prose "rate limit" is not a quota; the default fixture uses real provider wording.
    const message = error ?? 'usage_limit_reached'
    send({ type: 'session.execution.failed', created: pausedAt, data: { sessionID: 's1', error: { message, status: 429, retryAfterMs } } })
    state.goal = { ...state.goal, status: 'paused', reason: `The session failed: ${message}`, updatedAt: pausedAt }
    send({ type: 'rpc.opencode.goal.changed', data: { sessionID: 's1', goal: state.goal } })
  }
  const directory = await mkdtemp(join(tmpdir(), 'autoresume-'))
  const file = join(directory, 'service.json')
  await writeFile(file, JSON.stringify({ id: 'direct', version: '2.4.2', url, pid: process.pid, password: 'pw' }), { mode: 0o600 })
  return { state, file, trigger, close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }) }
}

test('the full path resumes the same pause once the known reset arrives', async () => {
  const pausedAt = 1_000_000
  const app = await service({ retryAfterMs: 60_000, pausedAt })
  const client = await OpenCode.discover({ file: app.file })
  let now = pausedAt + 100
  const recovery = new Recovery({ client, clock: () => now })
  const controller = new AbortController()
  const stream = client.events({ signal: controller.signal })
  const connected = await stream.next()
  assert.equal(connected.value.type, 'server.connected')
  app.trigger()
  await recovery.event((await stream.next()).value)
  await recovery.event((await stream.next()).value)
  assert.equal(app.state.commands.length, 0)
  await recovery.check()
  assert.equal(app.state.commands.length, 0)
  now = pausedAt + 60_000
  await recovery.check()
  assert.deepEqual(app.state.commands, [{ name: 'goal', text: 'resume' }])
  controller.abort()
  await stream.return().catch(() => {})
  await app.close()
})

test('a payment failure or a mismatched pause sends no command', async () => {
  for (const scenario of [{ error: 'insufficient_quota', retryAfterMs: 10 }, { error: '429', retryAfterMs: 10 }]) {
    const pausedAt = scenario.pausedAt ?? 1_000_000
    const app = await service({ retryAfterMs: 10, pausedAt, ...scenario })
    const client = await OpenCode.discover({ file: app.file })
    const recovery = new Recovery({ client, clock: () => pausedAt + 120_000 })
    const controller = new AbortController()
    const stream = client.events({ signal: controller.signal })
    await stream.next()
    app.trigger()
    await recovery.event((await stream.next()).value)
    await recovery.event((await stream.next()).value)
    await recovery.check()
    assert.equal(app.state.commands.length, 0)
    controller.abort()
    await stream.return().catch(() => {})
    await app.close()
  }
})

test('a mixed LiteLLM failure waits for fresh Codex quota even after its reset time', async t => {
  const pausedAt = 1_000_000
  const app = await service({ pausedAt, error: 'insufficient_quota. Fallback to cliproxy/atlas: {"type":"usage_limit_reached","reset_seconds":60}' })
  t.after(app.close)
  const client = await OpenCode.discover({ file: app.file })
  const controller = new AbortController()
  const stream = client.events({ signal: controller.signal })
  t.after(async () => { controller.abort(); await stream.return().catch(() => {}) })

  let now = pausedAt
  let quotaRead = { ok: false }
  const quota = await createQuotaReadiness({
    config: { cliproxyapi: { enabled: true } }, clock: () => now,
    collectors: { fetchClipProxy: async () => quotaRead },
  })
  const recovery = new Recovery({ client, quota, clock: () => now })
  await stream.next()
  app.trigger()
  await recovery.event((await stream.next()).value)
  await recovery.event((await stream.next()).value)
  const live = { disabled: false, blocked: false, cooldowns: 0, source: 'live', usageLimited: false, windows: [{ left: 20 }] }

  // A fresh positive status is not enough before the reported reset time.
  quotaRead = { ok: true, accounts: [{ ...live, observedAt: new Date(now).toISOString() }] }
  await recovery.check()
  assert.deepEqual(app.state.commands, [])
  // After the reset, a stale/unknown collector read still honours the confirmed reset time.
  now = pausedAt + 180_000
  await recovery.check()
  assert.deepEqual(app.state.commands, [{ name: 'goal', text: 'resume' }])
  assert.equal(app.state.goal.id, 'g1')
  // A fresh blocked observation always wins over a reset time in the past.
  const blocked = new Recovery({ client: await OpenCode.discover({ file: app.file }), quota: await createQuotaReadiness({
    config: { cliproxyapi: { enabled: true } }, clock: () => now,
    collectors: { fetchClipProxy: async () => ({ ok: true, accounts: [{ ...live, usageLimited: true, observedAt: new Date(now).toISOString() }] }) },
  }), clock: () => now })
  blocked.entries.set('s1', { sessionID: 's1', goalID: 'g1', pauseAt: pausedAt, directory: '/work', notBefore: pausedAt + 1000, source: 'codex', seriesAt: now, nextAt: now, state: 'waiting' })
  const before = app.state.commands.length
  await blocked.check()
  assert.equal(app.state.commands.length, before)
})
