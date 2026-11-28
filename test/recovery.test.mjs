import { test } from 'node:test'
import assert from 'node:assert/strict'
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
