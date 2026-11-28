import test from 'node:test'
import assert from 'node:assert/strict'
import { OpenCode } from '../src/opencode.mjs'
import {
  REVIEWER_PAUSE_REASON,
  REVIEWER_PREFIX,
  createReviewerEvidence,
  createReviewerPlugin,
} from '../src/reviewer.mjs'

const sessionID = 'ses_1'
const model = { providerID: 'litellm', modelID: 'reviewer-model' }
const directory = '/work'
const paused = { id: 'goal-1', status: 'paused', updatedAt: 1010, reason: REVIEWER_PAUSE_REASON }
const active = { id: 'goal-1', status: 'active', updatedAt: 990 }

function harness({ classify, ...options } = {}) {
  const hooks = {}
  const store = new Map()
  const calls = []
  const pluginCalls = []
  const f = {
    goal: active,
    now: 1000,
    store,
    calls,
    pluginCalls,
    setGoal: value => {
      f.goal = value
    },
  }
  f.ctx = {
    session: {
      hook: async (name, callback) => {
        hooks[name] = callback
      },
    },
    storage: {
      get: async key => JSON.parse(JSON.stringify(store.get(key) ?? null)) ?? undefined,
      set: async (key, value) => {
        store.set(key, JSON.parse(JSON.stringify(value)))
      },
      remove: async key => {
        store.delete(key)
      },
    },
    rpc: definition => ({
      get: async input => {
        pluginCalls.push({ id: definition.id, input })
        return f.goal
      },
    }),
  }
  f.ctx.rpc.register = async (definition, handlers) => {
    f.handlers = handlers
  }
  f.plugin = createReviewerPlugin({
    classify: classify ?? ((error, seenModel, occurredAt) => {
      calls.push({ error, model: seenModel, occurredAt })
      return { notBefore: 5000, source: 'codex', secret: 'drop me' }
    }),
    clock: () => f.now,
    ...options,
  })
  f.generate = (text = REVIEWER_PREFIX, id = sessionID, seenModel = model) =>
    hooks.generate({ sessionID: id, model: seenModel, messages: [{ role: 'user', content: [{ type: 'text', text }] }] })
  // Raw hook dispatch without waiting for detached inspections, for tests that interleave two responses.
  f.respond = (body, { status = 429, kind = 'generate', id = sessionID, response, headers } = {}) =>
    hooks['http.response']({
      sessionID: id,
      model,
      kind,
      response: response ?? new Response(body, { status, headers: { 'content-type': 'application/json', ...headers } }),
    })
  f.response = async (body, options = {}) => {
    await f.respond(body, options)
    await f.plugin.whenIdle()
  }
  f.read = () => f.handlers.get({ sessionID })
  return f
}

async function started(options) {
  const f = harness(options)
  await f.plugin.setup(f.ctx)
  return f
}

test('reviewer identity is strict: text prefix in the last message of a generate request', async () => {
  const nonReviewer = await started()
  await nonReviewer.generate('ordinary generate prompt')
  await nonReviewer.response('{"error":{"type":"provider.quota"}}')
  assert.equal(nonReviewer.calls.length, 0)
  assert.equal(nonReviewer.store.size, 0)

  const primary = await started()
  await primary.generate()
  await primary.response('{"error":{"type":"provider.quota"}}', { kind: 'primary' })
  assert.equal(primary.calls.length, 0, 'the reviewer request is tagged kind generate')
  assert.equal(primary.store.size, 0)

  const other = await started()
  await other.generate(REVIEWER_PREFIX, 'ses_other')
  await other.response('{"error":{"type":"provider.quota"}}', { id: 'ses_1' })
  assert.equal(other.calls.length, 0, 'the response must belong to the reviewer session')
  assert.equal(other.store.size, 0)

  const reviewer = await started()
  await reviewer.generate()
  await reviewer.response('{"error":{"type":"provider.quota"}}')
  assert.equal(reviewer.calls.length, 1)
})

test('a confirmed reviewer quota failure is sanitized and bound to the exact native pause', async () => {
  const f = await started()
  await f.generate()
  await f.response('{"error":{"type":"provider.quota","message":"raw provider text","retryAfterMs":4000}}')

  assert.deepEqual(f.calls.map(call => [call.model, call.occurredAt]), [[model, 1000]])
  assert.equal(f.calls[0].error.type, 'provider.quota')
  assert.match(f.calls[0].error.response.body, /raw provider text/, 'the classifier may read the bounded body')

  const persisted = JSON.stringify([...f.store])
  assert.doesNotMatch(persisted, /raw provider text|drop me|retryAfterMs/)

  f.setGoal(paused)
  assert.deepEqual(await f.read(), { goalID: 'goal-1', pauseAt: 1010, notBefore: 5000, source: 'codex', observedAt: 1000 })
  assert.deepEqual(f.pluginCalls, [
    { id: 'opencode.goal', input: { sessionID } },
    { id: 'opencode.goal', input: { sessionID } },
  ])
})

test('a failure before the pause stays pending, then binds the same revision pause once it lands', async () => {
  const f = await started()
  await f.generate()
  await f.response('{"error":{"type":"provider.quota"}}')
  // The idle hook writes the pause after the reviewer throws; reading too early must not discard it.
  assert.equal(await f.read(), null)
  assert.equal(f.store.size, 1)
  f.setGoal(paused)
  assert.deepEqual(await f.read(), { goalID: 'goal-1', pauseAt: 1010, notBefore: 5000, source: 'codex', observedAt: 1000 })
})

test('a general pause reason, stale pause, other goal or paused-without-evidence is not bound', async () => {
  const f = await started()
  await f.generate()
  await f.response('{"error":{"type":"provider.quota"}}')

  f.setGoal({ ...paused, reason: 'Paused by the user' })
  assert.equal(await f.read(), null)
  assert.equal(f.store.size, 0)

  f.setGoal(active)
  await f.generate()
  await f.response('{"error":{"type":"provider.quota"}}')
  f.setGoal(active)
  assert.equal(await f.read(), null)
  assert.equal(f.store.size, 1, 'an active same-revision goal keeps the record pending')

  await f.generate()
  await f.response('{"error":{"type":"provider.quota"}}')
  f.setGoal({ ...paused, id: 'goal-2' })
  assert.equal(await f.read(), null)
  assert.equal(f.store.size, 0)

  f.setGoal(active)
  await f.generate()
  await f.response('{"error":{"type":"provider.quota"}}')
  f.setGoal({ ...paused, updatedAt: 900 })
  assert.equal(await f.read(), null, 'a pause that predates the failing revision is not this failure')
})

test('a pause outside the correlation window is stale and deleted', async () => {
  const f = await started()
  await f.generate()
  await f.response('{"error":{"type":"provider.quota"}}')
  f.setGoal({ ...paused, updatedAt: 1000 + 31_000 })
  assert.equal(await f.read(), null)
  assert.equal(f.store.size, 0)
})

test('an unrelated later failure after a success is not evidence', async () => {
  const f = await started()
  await f.generate()
  await f.response('{"error":{"type":"provider.quota"}}')
  await f.generate()
  await f.response('{"verdict":"done"}', { status: 200 })
  f.setGoal({ ...paused, updatedAt: 40_000 })
  assert.equal(await f.read(), null)
})

test('a success clears an earlier failed reviewer attempt', async () => {
  const f = await started()
  await f.generate()
  await f.response('{"error":{"type":"provider.quota"}}')
  assert.equal(f.store.size, 1)
  await f.generate()
  await f.response('{"verdict":"done"}', { status: 200 })
  assert.equal(f.store.size, 0)
  f.setGoal(paused)
  assert.equal(await f.read(), null)
})

test('proven temporary quota without a reset clock is stored as notBefore null', async () => {
  const f = await started({ classify: () => ({ notBefore: null, source: 'go' }) })
  await f.generate()
  await f.response('{"error":{"type":"provider.quota"}}')
  f.setGoal(paused)
  assert.deepEqual(await f.read(), { goalID: 'goal-1', pauseAt: 1010, notBefore: null, source: 'go', observedAt: 1000 })
})

test('non-quota reviewer errors and malformed classifier output store nothing', async () => {
  for (const classify of [() => null, () => ({ notBefore: 'soon' }), () => ({ notBefore: 5000, source: 'other' }), () => { throw new Error('boom') }]) {
    const f = await started({ classify })
    await f.generate()
    await f.response('{"error":{"type":"provider.auth"}}')
    assert.equal(f.store.size, 0)
    f.setGoal(paused)
    assert.equal(await f.read(), null)
  }
})

test('terminal SSE error frames inside HTTP 200 are classified without swallowing the stream', async () => {
  const f = await started()
  await f.generate()
  const body = 'data: {"type":"error","error":{"type":"rate_limit_error","message":"slow down","resets_in_seconds":10}}\n\n'
  const streamed = new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  await f.response(undefined, { response: streamed })
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].error.type, 'rate_limit_error')
  assert.equal(f.calls[0].error.retryAfterMs, 10_000)
  assert.equal(await streamed.text(), body)
})

test('the pinned Chat Completions error frame keeps type and string code in one bounded body', async () => {
  const f = await started()
  await f.generate()
  const frame = 'data: {"error":{"type":"insufficient_quota","code":"insufficient_quota","message":"Error during fallback to cliproxy/mock: {\\"error\\":{\\"type\\":\\"usage_limit_reached\\",\\"resets_in_seconds\\":1}}"}}\n\n'
  await f.response(undefined, { response: new Response(frame, { status: 200, headers: { 'content-type': 'text/event-stream' } }) })
  assert.equal(f.calls.length, 1)
  const error = f.calls[0].error
  assert.equal(error.type, 'insufficient_quota')
  assert.equal(error.message, '', 'untrusted text is passed once, not duplicated')
  assert.match(error.response.body, /"code":"insufficient_quota"/)
  assert.match(error.response.body, /fallback to cliproxy\/mock/)
  assert.equal(error.status, undefined, 'a 200 transport carries no error status')
})

test('a numeric error code is the HTTP status, a string code stays in the raw body', async () => {
  const f = await started()
  await f.generate()
  const frame = 'data: {"error":{"message":"slow down","code":429}}\n\n'
  await f.response(undefined, { response: new Response(frame, { status: 200, headers: { 'content-type': 'text/event-stream' } }) })
  assert.equal(f.calls[0].error.status, 429)

  const g = await started()
  await g.generate()
  await g.response(undefined, {
    response: new Response('data: {"error":{"message":"blocked","code":"insufficient_quota"}}\n\n', {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }),
  })
  assert.equal(g.calls[0].error.status, undefined)
  assert.match(g.calls[0].error.response.body, /"code":"insufficient_quota"/)
})

test('a normal HTTP 200 SSE reviewer answer is success, not an error frame', async () => {
  const f = await started()
  await f.generate()
  await f.response('{"error":{"type":"provider.quota"}}')
  const body = 'data: {"verdict":"done","reason":"all good"}\n\n'
  await f.generate()
  await f.response(undefined, { response: new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }) })
  assert.equal(f.calls.length, 1, 'only the first failure reached the classifier')
  assert.equal(f.store.size, 0)
})

test('a clone is bounded: oversized or unreadable bodies are not evidence', async () => {
  const f = await started({ maxBodyBytes: 32 })
  await f.generate()
  await f.response(`${'x'.repeat(100)} {"error":{"type":"provider.quota"}}`, { status: 200 })
  assert.equal(f.calls.length, 0)
  f.setGoal(paused)
  assert.equal(await f.read(), null)
})

test('an uncloneable response is ignored', async () => {
  const f = await started()
  await f.generate()
  const response = new Response('{"error":{"type":"provider.quota"}}', { status: 429 })
  response.clone = () => {
    throw new Error('cannot clone')
  }
  await f.response(undefined, { response })
  assert.equal(f.calls.length, 0)
})

test('storage failures do not throw into OpenCode work, and errors from the classifier are contained', async () => {
  const f = await started()
  f.ctx.storage.set = async () => {
    throw new Error('disk full')
  }
  await f.generate()
  await f.response('{"error":{"type":"provider.quota"}}')
  f.setGoal(paused)
  assert.equal(await f.read(), null)

  const failing = await started({ classify: () => { throw new Error('classifier failed') } })
  await failing.generate()
  await failing.response('{"error":{"type":"provider.quota"}}')
  assert.equal(failing.store.size, 0)
})

test('a stalled response body is abandoned within the bound and the real stream stays readable', async () => {
  const f = await started({ timeoutMs: 20 })
  await f.generate()
  const body = '{"verdict":"done"}'
  const response = new Response(body, { status: 500 })
  const startedAt = Date.now()
  await f.response(undefined, { response })
  assert.ok(Date.now() - startedAt < 1_000)
  assert.equal(await response.text(), body)
})

test('a slow old failure body that completes after a newer success never becomes evidence', async () => {
  const f = await started()
  await f.generate()
  let release
  const gate = new Promise(resolve => { release = resolve })
  const slow = new Response(new ReadableStream({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode('{"error":{"type":"provider.quota"}}'))
      await gate
      controller.close()
    },
  }), { status: 429, headers: { 'content-type': 'application/json' } })
  const first = f.respond(undefined, { response: slow })
  await new Promise(resolve => setImmediate(resolve))
  // The newer reviewer attempt succeeds and clears the key while the old body is still unread.
  await f.generate()
  await f.response('{"verdict":"done"}', { status: 200 })
  assert.equal(f.store.size, 0)
  release()
  await first
  await f.plugin.whenIdle()
  assert.equal(f.store.size, 0, 'the older failure must not overwrite the newer success')
  f.setGoal(paused)
  assert.equal(await f.read(), null)
})

test('two overlapping failures keep only the latest observation for the same attempt', async () => {
  // The newer retry is a hard auth failure, so it clears; the stale quota body must not resurrect evidence.
  const f = await started({ classify: error => error.type === 'provider.quota' ? { notBefore: 5000 } : null })
  await f.generate()
  let release
  const gate = new Promise(resolve => { release = resolve })
  const old = new Response(new ReadableStream({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode('{"error":{"type":"provider.quota"}}'))
      await gate
      controller.close()
    },
  }), { status: 429, headers: { 'content-type': 'application/json' } })
  const pendingOld = f.respond(undefined, { response: old })
  await new Promise(resolve => setImmediate(resolve))
  // A retry of the same request produces a newer response; the stale body must not win afterwards.
  await f.response(undefined, { response: new Response('{"error":{"type":"provider.auth"}}', { status: 401, headers: { 'content-type': 'application/json' } }) })
  release()
  await pendingOld
  await f.plugin.whenIdle()
  assert.equal(f.store.size, 0)
})

test('a Retry-After header is captured as validated seconds or an HTTP-date', async () => {
  const seconds = await started()
  await seconds.generate()
  await seconds.response(undefined, { response: new Response('{"error":{"message":"slow down"}}', { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '120' } }) })
  assert.equal(seconds.calls.at(-1).error.retryAfterMs, 120_000)

  const date = await started()
  // A real clock: the sanity bound rejects a date more than a year from the observation.
  date.now = Date.parse('2026-01-01T00:00:00Z')
  await date.generate()
  const at = new Date(date.now + 60_000).toUTCString()
  await date.response(undefined, { response: new Response('{"error":{"message":"slow down"}}', { status: 429, headers: { 'content-type': 'application/json', 'retry-after': at } }) })
  assert.equal(date.calls.at(-1).error.retryAfterMs, Date.parse(at) - date.calls.at(-1).occurredAt)

  for (const header of ['soon', '-5', '0', '1e9', 'Wed, 32 Jan 2026 00:00:00 GMT']) {
    const invalid = await started()
    await invalid.generate()
    await invalid.response(undefined, { response: new Response('{"error":{"message":"slow down"}}', { status: 429, headers: { 'content-type': 'application/json', 'retry-after': header } }) })
    assert.equal(invalid.calls.at(-1).error.retryAfterMs, undefined, header)
  }
})

test('reader helper returns only the normalized signal bound to the exact current pause', async () => {
  const requests = []
  const record = { goalID: paused.id, pauseAt: paused.updatedAt, notBefore: 5000, source: 'codex', observedAt: 1000, extra: 'x' }
  const client = {
    request: async (path, options) => {
      requests.push({ path, options })
      return { output: record }
    },
  }
  const evidence = createReviewerEvidence({ client })
  const session = { id: sessionID, location: { directory } }

  assert.deepEqual(await evidence({ session, goal: paused }), { notBefore: 5000, source: 'codex' })
  assert.equal(requests[0].path, '/api/rpc/opencode.goal-autoresume/get')
  assert.deepEqual(requests[0].options, {
    method: 'POST',
    query: { 'location[directory]': directory },
    body: { input: { sessionID } },
  })

  assert.equal(await evidence({ session, goal: { ...paused, updatedAt: 1011 } }), null)
  assert.equal(await evidence({ session, goal: { ...paused, reason: 'Paused by the user' } }), null)
  assert.equal(await evidence({ session, goal: { ...paused, status: 'active' } }), null)
  assert.equal(await evidence({ session, goal: { ...paused, id: 'goal-2' } }), null)

  // A configured directory stands in for a session projection without one.
  const fallback = createReviewerEvidence({ client, directory })
  assert.deepEqual(await fallback({ session: { id: sessionID }, goal: paused }), { notBefore: 5000, source: 'codex' })
})

test('reader helper is fail-open when the service, plugin or record is unavailable', async () => {
  const session = { id: sessionID, location: { directory } }
  for (const client of [
    { request: async () => { throw new Error('unavailable') } },
    { request: async () => ({ output: null }) },
    { request: async () => ({}) },
    {},
  ]) {
    assert.equal(await createReviewerEvidence({ client })({ session, goal: paused }), null)
  }
  assert.equal(await createReviewerEvidence({ client: { request: async () => ({ output: { goalID: 'goal-1', pauseAt: 1010, notBefore: 'x' } }) } })({ session, goal: paused }), null)
  assert.equal(await createReviewerEvidence({})({ session, goal: paused }), null)
})
