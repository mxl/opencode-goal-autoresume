import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createQuotaReadiness } from '../src/quota-source.mjs'

const now = 1800000000000
const make = (go, codex) => createQuotaReadiness({ clock: () => now, config: { opencodeGo: { enabled: true }, cliproxyapi: { enabled: true } }, collectors: { fetchGo: async () => go, fetchClipProxy: async () => codex } })
const account = (props = {}) => ({ source: 'live', observedAt: new Date(now).toISOString(), disabled: false, blocked: false, cooldowns: 0, usageLimited: false, windows: [{ left: 20 }], ...props })

test('fresh Codex requires one routable account with quota in every window', async () => {
  let adapter = await make(null, { ok: true, accounts: [account()] })
  assert.equal(await adapter.readiness({ source: 'codex' }), true)
  adapter = await make(null, { ok: true, accounts: [account({ windows: [{ left: 0 }] }), account({ disabled: true })] })
  assert.equal(await adapter.readiness({ source: 'codex' }), false)
  adapter = await make(null, { ok: true, accounts: [account({ source: 'captured' })] })
  assert.equal(await adapter.readiness({ source: 'codex' }), null)
})
test('Go requires every rolling, weekly and monthly window to be fresh and unblocked', async () => {
  const good = { left: 20, limited: false }
  assert.equal(await (await make({ ok: true, rolling: good, weekly: good, monthly: good })).readiness({ source: 'go' }), true)
  assert.equal(await (await make({ ok: true, rolling: good, weekly: { left: 0, limited: true }, monthly: good })).readiness({ source: 'go' }), false)
  assert.equal(await (await make({ ok: true, rolling: good, weekly: good })).readiness({ source: 'go' }), null)
})

test('unknown status, stale data, failures and unavailable sources are never positive proof', async () => {
  for (const result of [undefined, { ok: false }, { ok: true, accounts: [] }, { ok: true, accounts: [account({ observedAt: new Date(now - 120001).toISOString() })] }, { ok: true, accounts: [account({ windows: [] })] }, { ok: true, accounts: [account({ windows: [{ left: undefined }] })] }, { ok: true, accounts: [account({ usageLimited: undefined })] }]) {
    assert.equal(await (await make(null, result)).readiness({ source: 'codex' }), null)
  }
  const unavailable = await createQuotaReadiness({ usagePath: '/nonexistent/opencode-usage' })
  assert.equal(unavailable.supported('codex'), false)
  assert.equal(await unavailable.readiness({ source: 'codex' }), null)
  const failing = await createQuotaReadiness({ config: { cliproxyapi: { enabled: true } }, collectors: { fetchClipProxy: async () => { throw new Error('secret') } } })
  assert.equal(failing.supported('codex'), true)
  assert.equal(await failing.readiness({ source: 'codex' }), null)
  assert.equal(await failing.readiness({ source: 'unknown' }), null)
})

test('loads the existing collector API only from a trusted absolute directory', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'quota-source-'))
  try {
    await writeFile(join(dir, 'package.json'), '{"type":"module"}')
    await writeFile(join(dir, 'config.js'), 'export function loadConfig() { return { config: { opencodeGo: { enabled: true } } } }')
    await writeFile(join(dir, 'collectors.js'), 'export function createCollectors() { return { fetchGo: async () => ({ ok: true, rolling: { left: 50, limited: false }, weekly: { left: 30, limited: false }, monthly: { left: 20, limited: false } }) } }')
    const adapter = await createQuotaReadiness({ usagePath: dir })
    assert.equal(adapter.supported('go'), true)
    assert.equal(await adapter.readiness({ source: 'go' }), true)
    assert.equal((await createQuotaReadiness({ usagePath: '.' })).supported('go'), false)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('an account status that is not usable is never positive proof', async () => {
  for (const status of ['error', 'unavailable', 'invalid', 'expired', 'revoked', 'disabled', 'unauthorized', 'error: token expired']) {
    const adapter = await make(null, { ok: true, accounts: [account({ status }), account({ status: 'ok', windows: [{ left: 0 }] })] })
    // The first account is skipped, so no routable account remains and the result is a known block, not readiness.
    assert.equal(await adapter.readiness({ source: 'codex' }), false, status)
  }
  for (const status of ['ok', 'active', 'ready', '']) {
    const adapter = await make(null, { ok: true, accounts: [account({ status })] })
    assert.equal(await adapter.readiness({ source: 'codex' }), true, status || '(empty)')
  }
})

test('concurrent readiness reads share one in-flight request per source', async () => {
  let goFetches = 0, codexFetches = 0
  let release
  const gate = new Promise(resolve => { release = resolve })
  const adapter = await createQuotaReadiness({
    clock: () => now,
    config: { opencodeGo: { enabled: true }, cliproxyapi: { enabled: true } },
    collectors: {
      fetchGo: async () => { goFetches++; await gate; return { ok: true, rolling: { left: 20, limited: false }, weekly: { left: 20, limited: false }, monthly: { left: 20, limited: false } } },
      fetchClipProxy: async () => { codexFetches++; await gate; return { ok: true, accounts: [account()] } },
    },
  })
  const pending = [
    adapter.readiness({ source: 'codex' }), adapter.readiness({ source: 'codex' }), adapter.readiness({ source: 'codex' }),
    adapter.readiness({ source: 'go' }), adapter.readiness({ source: 'go' }),
  ]
  release()
  assert.deepEqual(await Promise.all(pending), [true, true, true, true, true])
  assert.equal(codexFetches, 1)
  assert.equal(goFetches, 1)
  // The coalesced observation is not cached across a later pass, so a reset is re-read.
  await adapter.readiness({ source: 'codex' })
  assert.equal(codexFetches, 2)
})

test('a stalled collector is bounded and treated as unknown', async () => {
  let release
  const adapter = await createQuotaReadiness({
    config: { cliproxyapi: { enabled: true } },
    collectors: { fetchClipProxy: () => new Promise(resolve => { release = resolve }) },
    timeoutMs: 10,
  })
  assert.equal(await adapter.readiness({ source: 'codex' }), null)
  release({ ok: true, accounts: [] })
})
