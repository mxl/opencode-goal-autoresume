import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createQuotaReadiness } from '../src/quota-source.mjs'
import { Recovery } from '../src/recovery.mjs'

test('a confirmed failure resumes the same pause only after reset', async () => {
  let now = 1000
  const goal = { id: 'g', status: 'paused', updatedAt: 1100, reason: 'The session failed: Rate limit reached' }
  const calls = []
  const client = {
    session: async () => ({ id: 's', location: { directory: '/project' }, time: {} }),
    goal: async () => goal,
    active: async () => ({}),
    resume: async id => calls.push(id),
  }
  const recovery = new Recovery({ client, clock: () => now })
  await recovery.event({ type: 'session.execution.failed', created: 1000, data: { sessionID: 's', error: { message: 'Rate limit reached', retryAfterMs: 1000 } } })
  await recovery.event({ type: 'rpc.opencode.goal.changed', data: { sessionID: 's', goal } })
  await recovery.check()
  assert.deepEqual(calls, [])
  now = 2000
  await recovery.check()
  assert.deepEqual(calls, ['s'])
})

test('all ready sessions launch without waiting for another command', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const calls = []
  const client = {
    session: async id => ({ id, location: { directory: '/p' }, time: {} }),
    goal: async id => ({ id: `g${id}`, status: 'paused', updatedAt: 5 }),
    active: async () => ({}),
    resume: async id => { calls.push(id); if (id === '1') await gate },
  }
  const seed = ['1', '2'].map(sessionID => ({ sessionID, goalID: `g${sessionID}`, pauseAt: 5, directory: '/p', notBefore: 0 }))
  const recovery = new Recovery({ client, seed, clock: () => 10 })
  const pending = recovery.check()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls.sort(), ['1', '2'])
  release()
  await pending
})

test('stale or unsafe state and unknown readiness never resume', async () => {
  let goal = { id: 'g', status: 'paused', updatedAt: 5 }
  let session = { id: 's', location: { directory: '/p' }, time: {} }
  let active = {}
  let ready = true
  const calls = []
  const client = { session: async () => session, goal: async () => goal, active: async () => active, resume: async () => calls.push('s') }
  const seed = [{ sessionID: 's', goalID: 'g', pauseAt: 5, directory: '/p', notBefore: 0 }]
  const make = () => new Recovery({ client, seed, readiness: async () => ready, clock: () => 10 })
  ready = undefined; await make().check(); ready = true
  active = { s: { type: 'running' } }; await make().check(); active = {}
  session = { ...session, time: { archived: 1 } }; await make().check(); session = { ...session, time: {} }
  for (goal of [null, { id: 'other', status: 'paused', updatedAt: 5 }, { id: 'g', status: 'active', updatedAt: 5 }, { id: 'g', status: 'paused', updatedAt: 6 }]) await make().check()
  assert.deepEqual(calls, [])
})

test('an unrelated or unconfirmed failure cannot authorize a pause', async () => {
  const calls = []
  const goal = { id: 'g', status: 'paused', updatedAt: 101, reason: 'Paused by the user' }
  const client = { session: async () => ({ id: 's', location: { directory: '/p' }, time: {} }), goal: async () => goal, active: async () => ({}), resume: async () => calls.push('s') }
  const recovery = new Recovery({ client, clock: () => 200 })
  for (const message of ['Rate limit reached', '429', 'insufficient_quota', 'Unauthorized']) {
    await recovery.event({ type: 'session.execution.failed', created: 100, data: { sessionID: 's', error: { message, retryAfterMs: 1 } } })
    await recovery.event({ type: 'rpc.opencode.goal.changed', data: { sessionID: 's', goal } })
  }
  await recovery.check()
  assert.deepEqual(calls, [])
})

test('classifier receives the latest assistant model after failure', async () => {
  let observed
  const goal = { id: 'g', status: 'paused', updatedAt: 101, reason: 'The session failed: limited' }
  const client = { session: async () => ({ id: 's', location: { directory: '/p' }, time: {} }), goal: async () => goal, messages: async () => ({ data: [{ type: 'assistant', model: { id: 'actual' } }] }), active: async () => ({}), resume: async () => {} }
  const recovery = new Recovery({ client, classifier: async (event, context) => { observed = context.messages; return { notBefore: 100 } }, clock: () => 200 })
  await recovery.event({ type: 'session.execution.failed', created: 100, data: { sessionID: 's', error: { message: 'limited' } } })
  assert.equal(observed.data[0].model.id, 'actual')
})

test('missing active map is not proof the session is idle', async () => {
  let sent = false
  const client = { session: async () => ({ id: 's', location: { directory: '/p' }, time: {} }), goal: async () => ({ id: 'g', status: 'paused', updatedAt: 5 }), active: async () => undefined, resume: async () => { sent = true } }
  const recovery = new Recovery({ client, seed: [{ sessionID: 's', goalID: 'g', pauseAt: 5, directory: '/p', notBefore: 0 }], clock: () => 10 })
  await recovery.check()
  assert.equal(sent, false)
})

test('unknown reset survives a restart and waits fifteen minutes', async () => {
  let now = 1000, saved = [], calls = 0
  const goal = { id: 'g', status: 'paused', updatedAt: 1001, reason: 'The session failed: limited' }
  const client = { session: async () => ({ id: 's', location: { directory: '/p' }, time: {} }), goal: async () => goal, active: async () => ({}), resume: async () => { calls++ } }
  const options = { client, clock: () => now, classifier: async () => ({ notBefore: null }), write: async entries => { saved = entries } }
  await new Recovery(options).event({ type: 'session.execution.failed', created: 1000, data: { sessionID: 's', error: { message: 'limited' } } })
  const restored = new Recovery({ ...options, seed: saved })
  await restored.check(); assert.equal(calls, 0)
  now += 15 * 60_000
  await restored.check(); assert.equal(calls, 1)
})

const MIN = 60_000, H = 60 * MIN, D = 24 * H
const page = (ids, cursor) => ({ data: ids.map(id => ({ id })), cursor: { next: cursor } })
function env(overrides = {}) {
  let now = 1_000_000
  const goal = { id: 'g', status: 'paused', updatedAt: 999_000, reason: 'The session failed: limited' }
  const calls = []
  const base = {
    session: async id => ({ id, location: { directory: '/p' }, time: {} }),
    goal: async () => goal,
    active: async () => ({}),
    resume: async id => { calls.push({ id, at: now }) },
    messages: async () => ({ data: [] }),
  }
  const client = { ...base, ...overrides.client }
  const options = { client, clock: () => now, ...overrides.options }
  const entry = { sessionID: 's', goalID: 'g', pauseAt: 999_000, directory: '/p', notBefore: null, ...overrides.entry }
  return { calls, entry, options, goal, get now() { return now }, set now(v) { now = v } }
}

test('a route with a status API waits instead of blind backoff', async () => {
  const e = env({ entry: { source: 'codex' }, options: { readiness: async () => null } })
  const r = new Recovery({ ...e.options, seed: [e.entry] })
  await r.check(); e.now += D
  await r.check()
  assert.deepEqual(e.calls, [])
})

test('fresh available status resumes a route without a reset time', async () => {
  const e = env({ entry: { source: 'go' }, options: { readiness: async () => true } })
  const r = new Recovery({ ...e.options, seed: [e.entry] })
  await r.check()
  assert.deepEqual(e.calls.map(c => c.id), ['s'])
})

test('a route with quota status and no reset date is checked immediately and after seven days', async () => {
  const e = env()
  const ready = { limited: false, left: 20 }
  const weekly = { limited: true, left: 0 }
  let checks = 0
  const quota = await createQuotaReadiness({
    config: { opencodeGo: { enabled: true } }, clock: e.options.clock,
    collectors: { fetchGo: async () => { checks++; return { ok: true, rolling: ready, weekly, monthly: ready } } },
  })
  const r = new Recovery({ ...e.options, quota, classifier: async () => ({ source: 'go', notBefore: null }) })
  await r.event({ type: 'session.execution.failed', created: e.now, data: { sessionID: 's', error: { message: 'limited' } } })
  await r.check()
  assert.equal(checks, 1)
  assert.deepEqual(e.calls, [])
  e.now += 8 * D
  Object.assign(weekly, ready)
  await r.check()
  assert.deepEqual(e.calls.map(c => c.id), ['s'])
})

test('known blocked status never resumes', async () => {
  const e = env({ entry: { notBefore: 999_000 }, options: { readiness: async () => false } })
  const r = new Recovery({ ...e.options, seed: [e.entry] })
  e.now += 40 * D
  await r.check()
  assert.deepEqual(e.calls, [])
})

test('a reliable reset beyond seven days is still honoured', async () => {
  const e = env({ options: { readiness: async () => null } })
  const r = new Recovery({ ...e.options, seed: [{ ...e.entry, notBefore: e.now + 8 * D }] })
  await r.check(); e.now += 7 * D
  await r.check(); assert.deepEqual(e.calls, [])
  e.now += D
  await r.check(); assert.deepEqual(e.calls.map(c => c.id), ['s'])
})

test('unknown reset attempts stop after seven days and replay only once per wake', async () => {
  const e = env()
  const r = new Recovery({ ...e.options, seed: [{ ...e.entry, seriesAt: e.now, nextAt: e.now, attempts: 0 }] })
  await r.check()
  assert.equal(e.calls.length, 1)
  const gap = e.calls[0].at
  e.now += 10 * H
  await r.check()
  assert.equal(e.calls.length, 1)
  assert.equal(e.calls[0].at, gap)
  e.now = 1_000_000 + 7 * D
  await r.check(); await r.check()
  const after = e.calls.length
  e.now += D
  await r.check()
  assert.equal(e.calls.length, after)
})

test('an ambiguous send is not repeated immediately and only for the same idle pause', async () => {
  const e = env({ client: { resume: async () => { e.calls.push('s'); throw new Error('timeout') } } })
  const r = new Recovery({ ...e.options, seed: [{ ...e.entry, seriesAt: e.now, nextAt: e.now }] })
  await r.check(); assert.equal(e.calls.length, 1)
  await r.check(); assert.equal(e.calls.length, 1)
  e.now += 30 * MIN
  await r.check(); assert.equal(e.calls.length, 2)
})

test('an accepted send followed by a new quota pause keeps the same series horizon', async () => {
  const e = env({ options: { readiness: async () => true } })
  const r = new Recovery({ ...e.options, seed: [{ ...e.entry, seriesAt: 1_000, attempts: 2, nextAt: e.now }] })
  let saved = []
  r.write = async entries => { saved = entries }
  await r.check()
  e.goal.status = 'active'; e.goal.updatedAt = 1_000_100
  await r.check()
  assert.equal(r.entries.get('s').seriesAt, 1_000)
})

test('a newer pause survives an older slow accepted send', async () => {
  const e = env({ options: { readiness: async () => true, classifier: async () => ({ notBefore: null }) } })
  let finish
  e.options.client = { ...e.options.client, resume: async () => { await new Promise(r => { finish = r }) } }
  const r = new Recovery({ ...e.options, seed: [{ ...e.entry, seriesAt: e.now, nextAt: e.now }] })
  const slow = r.check()
  await new Promise(res => setImmediate(res))
  await r.event({ type: 'session.execution.failed', created: 1_000_500, data: { sessionID: 's', error: { message: 'limited' } } })
  e.goal.updatedAt = 1_000_400
  await r.event({ type: 'rpc.opencode.goal.changed', data: { sessionID: 's', goal: e.goal } })
  finish()
  await slow
  const entry = r.entries.get('s')
  assert.equal(entry.pauseAt, 1_000_400)
})

test('a staged revert is a user hold: no resume, and the entry stays queued', async () => {
  const e = env({ options: { readiness: async () => true } })
  e.options.client = { ...e.options.client, session: async id => ({ id, location: { directory: '/p' }, time: {}, revert: { messageID: 'm1' } }) }
  const r = new Recovery({ ...e.options, seed: [{ ...e.entry, seriesAt: e.now, nextAt: e.now }] })
  await r.check()
  assert.deepEqual(e.calls, [])
  assert.equal(r.entries.size, 1)
})

test('cancellation during the final HTTP reads prevents the POST', async () => {
  const e = env({ options: { readiness: async () => true } })
  let release, reading
  const started = new Promise(resolve => { reading = resolve })
  const gate = new Promise(resolve => { release = resolve })
  let reads = 0
  e.options.client.active = async () => { if (++reads === 2) { reading(); await gate }; return {} }
  const r = new Recovery({ ...e.options, seed: [{ ...e.entry, seriesAt: e.now, nextAt: e.now }] })
  const check = r.check()
  await started
  await r.event({ type: 'session.archived', data: { sessionID: 's' } })
  release()
  await check
  assert.deepEqual(e.calls, [])
})

test('abort during the final HTTP reads prevents the POST', async () => {
  const e = env({ options: { readiness: async () => true } })
  const controller = new AbortController()
  let release, reading
  const started = new Promise(resolve => { reading = resolve })
  const gate = new Promise(resolve => { release = resolve })
  let reads = 0
  e.options.client.active = async () => { if (++reads === 2) { reading(); await gate }; return {} }
  const r = new Recovery({ ...e.options, signal: controller.signal, seed: [{ ...e.entry, seriesAt: e.now, nextAt: e.now }] })
  const check = r.check()
  await started
  controller.abort()
  release()
  await check
  assert.deepEqual(e.calls, [])
})

test('an archive that lands during the intent write is caught by the post-intent guard', async () => {
  const e = env({ options: { readiness: async () => true } })
  let archived = false
  e.options.client = {
    ...e.options.client,
    session: async id => ({ id, location: { directory: '/p' }, time: archived ? { archived: 1 } : {}, revert: undefined }),
  }
  let writes = 0
  // The intent write itself is the race window: archive becomes visible right after it.
  const write = async () => { writes++; archived = true }
  const r = new Recovery({ ...e.options, write, seed: [{ ...e.entry, seriesAt: e.now, nextAt: e.now }] })
  await r.check()
  assert.ok(writes >= 1, 'the intent was persisted before the guard reran')
  assert.deepEqual(e.calls, [], 'the native POST must not follow an archived read')
  assert.equal(r.entries.size, 0)
})

test('a failed intent write never authorizes the command, and a later cycle retries after a fresh guard', async () => {
  const e = env({ options: { readiness: async () => true } })
  let fail = true
  const r = new Recovery({ ...e.options, write: async () => { if (fail) throw new Error('disk full') }, seed: [{ ...e.entry, seriesAt: e.now, nextAt: e.now }] })
  await r.check()
  assert.deepEqual(e.calls, [], 'no durable intent means no dispatch')
  fail = false
  e.now += 30 * MIN
  await r.check()
  assert.deepEqual(e.calls.map(c => c.id), ['s'])
})

test('a durability failure after acceptance is not reported as an ambiguous send', async () => {
  const e = env({ options: { readiness: async () => true } })
  const logs = []
  let writes = 0
  const r = new Recovery({
    ...e.options,
    write: async () => { writes++; if (writes > 1) throw new Error('disk full') },
    log: (level, event, fields) => logs.push({ level, event, ...fields }),
    seed: [{ ...e.entry, seriesAt: e.now, nextAt: e.now }],
  })
  await r.check()
  assert.deepEqual(e.calls.map(c => c.id), ['s'])
  assert.ok(logs.some(line => line.event === 'recovery.resume-accepted'))
  assert.ok(!logs.some(line => line.event === 'recovery.resume-ambiguous'))
  assert.ok(logs.some(line => line.event === 'recovery.durability-failed'))
})

test('a timeout after the server accepted does not repeat the command', async () => {
  const e = env({ options: { readiness: async () => true } })
  let goal = { ...e.goal }
  e.options.client = {
    ...e.options.client,
    goal: async () => goal,
    resume: async () => { goal = { ...goal, status: 'active', updatedAt: goal.updatedAt + 1 }; throw new Error('timeout') },
  }
  const r = new Recovery({ ...e.options, seed: [{ ...e.entry, seriesAt: e.now, nextAt: e.now }] })
  await r.check()
  assert.deepEqual(e.calls, [])
  e.now += 2 * H
  await r.check()
  assert.deepEqual(e.calls, [], 'the accepted command is observed as running, not sent again')
  assert.equal(r.entries.get('s').state, 'sent')
  // Once the goal finishes, observation removes the record without any further command.
  goal = { ...goal, status: 'complete', updatedAt: goal.updatedAt + 1 }
  await r.check()
  assert.equal(r.entries.size, 0)
  assert.deepEqual(e.calls, [])
})

test('an expired pause found later starts its series at the real pause time', async () => {
  const e = env({ options: { classifier: async () => ({ notBefore: null }) } })
  e.goal.updatedAt = e.now - 9 * D
  const r = new Recovery({ ...e.options, seed: [], client: {
    ...e.options.client,
    sessions: async cursor => page(cursor ? [] : ['s'], null),
    messages: async () => ({ data: [{ type: 'assistant', error: { message: 'limited' }, time: { completed: e.goal.updatedAt } }] }),
  } })
  await r.reconcile()
  assert.equal(r.entries.get('s').seriesAt, e.goal.updatedAt)
  await r.check()
  assert.deepEqual(e.calls, [], 'a nine-day-old pause does not get a fresh seven-day window')
  assert.equal(r.entries.get('s').state, 'expired')
  // A restart re-reads the tombstone instead of re-aging the same pause.
  const restored = new Recovery({ ...e.options, seed: [r.entries.get('s')] })
  await restored.reconcile()
  await restored.check()
  assert.deepEqual(e.calls, [])
})

test('a stale cached failure does not suppress historical evidence', async () => {
  const e = env({ options: { classifier: async () => ({ notBefore: null }) } })
  // A different, unrelated failure is cached for this session first.
  await new Recovery({ ...e.options }).event({ type: 'session.execution.failed', created: 5, data: { sessionID: 's', error: { message: 'unrelated' } } })
  const r = new Recovery({ ...e.options, client: {
    ...e.options.client,
    sessions: async cursor => page(cursor ? [] : ['s'], null),
    messages: async () => ({ data: [{ type: 'assistant', time: { completed: 999_000 }, error: { message: 'limited' } }] }),
  } })
  await r.event({ type: 'session.execution.failed', created: 5, data: { sessionID: 's', error: { message: 'unrelated' } } })
  await r.reconcile()
  assert.deepEqual([...r.entries.keys()], ['s'])
})

test('historical recovery pages past a long later conversation and isolates read failures', async () => {
  const e = env({ options: { classifier: async () => ({ notBefore: null }) } })
  const pages = {
    first: { data: [{ type: 'assistant', time: { completed: 999_500 }, error: { message: 'a later manual chat' } }], cursor: { next: 'p2' } },
    second: { data: [{ type: 'assistant', time: { completed: 999_000 }, error: { message: 'limited' } }], cursor: {} },
  }
  const seen = []
  const r = new Recovery({ ...e.options, client: {
    ...e.options.client,
    sessions: async cursor => page(cursor ? [] : ['s', 'broken'], null),
    goal: async id => id === 'broken' ? e.goal : e.goal,
    messages: async (id, options = {}) => {
      seen.push({ id, ...options })
      if (id === 'broken') throw new Error('read failed')
      return options.cursor ? pages.second : pages.first
    },
  } })
  await r.reconcile()
  assert.deepEqual([...r.entries.keys()], ['s'])
  assert.deepEqual(seen.slice(0, 2).map(item => item.cursor ?? 'first'), ['first', 'p2'])
  assert.ok(seen.every(item => item.type === 'assistant'), 'history reads only assistant messages')
})

test('a known reset resumes when the collector read is unknown, but a fresh block still wins', async () => {
  const e = env()
  let ready = null
  const r = new Recovery({ ...e.options, quota: { supported: () => true, readiness: async () => ready }, seed: [{ ...e.entry, source: 'codex', notBefore: e.now + H, seriesAt: e.now, nextAt: e.now }] })
  await r.check()
  assert.deepEqual(e.calls, [])
  e.now += H
  await r.check()
  assert.deepEqual(e.calls.map(c => c.id), ['s'], 'an unreadable source falls back to the known reset time')
  // A fresh blocked observation overrides even a reset deadline in the past.
  const blocked = env()
  r.entries.clear()
  Object.assign(r.entries, new Map([['s', { ...blocked.entry, source: 'codex', notBefore: blocked.now - 1, seriesAt: blocked.now, nextAt: 0 }]]))
  ready = false
  await r.check()
  assert.deepEqual(blocked.calls, [])
})

test('archive, deletion and real progress cancel or reset the series', async () => {
  const e = env({ options: { readiness: async () => true } })
  const r = new Recovery({ ...e.options, seed: [{ ...e.entry, state: 'sent', seriesAt: e.now, nextAt: e.now }] })
  await r.event({ type: 'session.archived', data: { sessionID: 's' } })
  assert.equal(r.entries.size, 0)
  const r2 = new Recovery({ ...e.options, seed: [{ ...e.entry, state: 'sent', seriesAt: e.now, nextAt: e.now }] })
  await r2.event({ type: 'session.step.ended', data: { sessionID: 's' } })
  assert.equal(r2.entries.size, 0, 'a step is real progress, so the old series ends')
  const r3 = new Recovery({ ...e.options, seed: [{ ...e.entry, seriesAt: e.now, nextAt: e.now }] })
  await r3.event({ type: 'session.deleted', data: { sessionID: 's' } })
  assert.equal(r3.entries.size, 0)
})

test('the in-memory failure cache stays bounded in count and age', async () => {
  const e = env({ options: { classifier: async () => null } })
  const r = new Recovery(e.options)
  for (let index = 0; index < 200; index++) await r.event({ type: 'session.execution.failed', created: index, data: { sessionID: `s${index}`, error: { message: 'limited' } } })
  assert.ok(r.failures.size <= 64, `cache size ${r.failures.size}`)
  e.now += 10 * MIN
  await r.event({ type: 'session.execution.failed', created: 1, data: { sessionID: 'late', error: { message: 'limited' } } })
  assert.ok(!r.failures.has('s0'), 'old entries are dropped')
})

test('historical pauses are reconciled page by page and need exact evidence', async () => {
  const e = env({ options: { classifier: async () => ({ notBefore: null }) } })
  const messages = {
    old: { data: [{ type: 'assistant', time: { completed: 10_000 }, error: { message: 'The session failed: limited' } }] },
    user: { data: [{ type: 'assistant', time: { completed: 999_000 }, error: { message: 'Paused by user' } }] },
    hit: { data: [{ type: 'assistant', time: { completed: 999_000 }, error: { message: 'limited' } }] },
  }
  const r = new Recovery({ ...e.options, seed: [], client: {
    ...e.options.client,
    sessions: async cursor => cursor ? page(['hit'], null) : page(['old', 'user'], 'p2'),
    messages: async id => messages[id],
    goal: async id => id === 'hit' ? e.goal : { ...e.goal, reason: 'Paused by the user' },
  } })
  await r.reconcile()
  assert.deepEqual([...r.entries.keys()], ['hit'])
  assert.equal(r.entries.get('hit').notBefore, null)
})

test('an accepted send is cancelled when the goal pauses again with a new revision', async () => {
  const calls = []
  const client = {
    session: async () => ({ id: 's', location: { directory: '/p' }, time: {} }),
    goal: async () => ({ id: 'g', status: 'paused', updatedAt: 1100 }),
    active: async () => ({}),
    resume: async () => calls.push('resume'),
  }
  const recovery = new Recovery({
    client, clock: () => 10_000,
    seed: [{ sessionID: 's', goalID: 'g', pauseAt: 1000, directory: '/p', notBefore: 0, state: 'sent' }],
  })
  await recovery.check()
  assert.deepEqual(calls, [])
  assert.equal(recovery.entries.size, 0)
})

test('operational logs describe queue and resume without provider text or prompts', async () => {
  const logs = []
  let now = 1000
  const failure = 'usage_limit_reached raw provider secret'
  const goal = { id: 'g', status: 'paused', updatedAt: 1000, reason: `The session failed: ${failure}` }
  const client = {
    session: async () => ({ id: 's', location: { directory: '/p' }, time: {} }),
    goal: async () => goal,
    active: async () => ({}),
    resume: async () => {},
  }
  const recovery = new Recovery({
    client, clock: () => now,
    classifier: async () => ({ notBefore: 1000 }),
    log: (level, event, fields) => logs.push({ level, event, ...fields }),
  })
  await recovery.event({ type: 'session.execution.failed', created: 1000, data: { sessionID: 's', error: { message: failure } } })
  assert.deepEqual(logs.map(line => line.event), ['recovery.queued'])
  now = 900
  await recovery.check()
  assert.deepEqual(logs.map(line => line.event), ['recovery.queued', 'recovery.waiting-schedule'])
  now = 1000
  await recovery.check()
  assert.deepEqual(logs.map(line => line.event), ['recovery.queued', 'recovery.waiting-schedule', 'recovery.resume-intent', 'recovery.resume-accepted'])
  assert.doesNotMatch(JSON.stringify(logs), /usage_limit|raw provider|prompt/)
})
