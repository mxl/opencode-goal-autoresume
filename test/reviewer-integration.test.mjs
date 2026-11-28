import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { OpenCode } from '../src/opencode.mjs'
import { REVIEWER_PAUSE_REASON, REVIEWER_PREFIX, createReviewerEvidence, createReviewerPlugin } from '../src/reviewer.mjs'

// A V2-shaped service exposing just the plugin RPC the worker reader calls.
async function service(handler) {
  const requests = []
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Basic ${Buffer.from('opencode:pw').toString('base64')}`) return res.writeHead(401).end()
    const url = new URL(req.url, 'http://local')
    let body = ''
    for await (const chunk of req) body += chunk
    const parsed = body ? JSON.parse(body) : undefined
    requests.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), body: parsed })
    const value = handler({ path: url.pathname, query: Object.fromEntries(url.searchParams), body: parsed })
    if (value === undefined) return res.writeHead(404).end()
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const client = new OpenCode({ url: `http://127.0.0.1:${server.address().port}`, password: 'pw' })
  return { client, requests, close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }) }
}

test('the default plugin uses the shared ticket-02 classifier and stores only its normalized signal', async () => {
  const hooks = {}
  const store = new Map()
  let handlers
  let goal = { id: 'g1', status: 'active', updatedAt: 990 }
  const plugin = createReviewerPlugin({ clock: () => 1000 })
  await plugin.setup({
    session: { hook: async (name, callback) => { hooks[name] = callback } },
    storage: { get: async key => store.get(key), set: async (key, value) => { store.set(key, value) }, remove: async key => { store.delete(key) } },
    rpc: Object.assign(() => ({ get: async () => goal }), { register: async (definition, value) => { handlers = value } }),
  })
  await hooks.generate({
    sessionID: 's1',
    model: { providerID: 'litellm', modelID: 'reviewer-model' },
    messages: [{ role: 'user', content: [{ type: 'text', text: REVIEWER_PREFIX }] }],
  })
  await hooks['http.response']({
    sessionID: 's1',
    model: { providerID: 'litellm', modelID: 'reviewer-model' },
    kind: 'generate',
    response: new Response('{"error":{"type":"provider.rate-limit","message":"Usage limit reached","retryAfterMs":4000}}', { status: 429 }),
  })
  await plugin.whenIdle()
  goal = { id: 'g1', status: 'paused', updatedAt: 1010, reason: REVIEWER_PAUSE_REASON }
  assert.deepEqual(await handlers.get({ sessionID: 's1' }), {
    goalID: 'g1',
    pauseAt: 1010,
    notBefore: 5000,
    observedAt: 1000,
  })
  assert.doesNotMatch(JSON.stringify([...store]), /Usage limit reached/)
})

test('the pinned fallback SSE frame through the real classifier yields the codex reset from its message', async () => {
  const hooks = {}
  const store = new Map()
  let handlers
  let goal = { id: 'g1', status: 'active', updatedAt: 990 }
  const plugin = createReviewerPlugin({ clock: () => 1000 })
  await plugin.setup({
    session: { hook: async (name, callback) => { hooks[name] = callback } },
    storage: { get: async key => store.get(key), set: async (key, value) => { store.set(key, value) }, remove: async key => { store.delete(key) } },
    rpc: Object.assign(() => ({ get: async () => goal }), { register: async (definition, value) => { handlers = value } }),
  })
  await hooks.generate({
    sessionID: 's1',
    model: { providerID: 'litellm', modelID: 'reviewer-model' },
    messages: [{ role: 'user', content: [{ type: 'text', text: REVIEWER_PREFIX }] }],
  })
  const frame = 'data: {"error":{"type":"insufficient_quota","code":"insufficient_quota","message":"Error during fallback to cliproxy/mock: {\\"error\\":{\\"type\\":\\"usage_limit_reached\\",\\"resets_in_seconds\\":1}}"}}\n\n'
  await hooks['http.response']({
    sessionID: 's1',
    model: { providerID: 'litellm', modelID: 'reviewer-model' },
    kind: 'generate',
    response: new Response(frame, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  })
  await plugin.whenIdle()
  goal = { id: 'g1', status: 'paused', updatedAt: 1010, reason: REVIEWER_PAUSE_REASON }
  assert.deepEqual(await handlers.get({ sessionID: 's1' }), {
    goalID: 'g1',
    pauseAt: 1010,
    notBefore: 2000,
    source: 'codex',
    observedAt: 1000,
  })
  assert.doesNotMatch(JSON.stringify([...store]), /cliproxy|usage_limit_reached|insufficient_quota/)
})

test('the worker reader uses the authenticated V2 RPC and accepts only the bound pause', async () => {
  const record = { goalID: 'g1', pauseAt: 1010, notBefore: 5000, source: 'codex', observedAt: 1000 }
  const app = await service(({ path, query }) =>
    path === '/api/rpc/opencode.goal-autoresume/get' && query['location[directory]'] === '/work' ? { output: record } : undefined,
  )
  try {
    const evidence = createReviewerEvidence({ client: app.client })
    const session = { id: 's1', location: { directory: '/work' } }
    const goal = { id: 'g1', status: 'paused', updatedAt: 1010, reason: REVIEWER_PAUSE_REASON }
    assert.deepEqual(await evidence({ session, goal }), { notBefore: 5000, source: 'codex' })
    assert.deepEqual(app.requests[0], {
      path: '/api/rpc/opencode.goal-autoresume/get',
      query: { 'location[directory]': '/work' },
      body: { input: { sessionID: 's1' } },
    })
    assert.equal(await evidence({ session, goal: { ...goal, updatedAt: 1011 } }), null)
    assert.equal(await evidence({ session, goal: { ...goal, reason: 'Paused by the user' } }), null)
  } finally {
    await app.close()
  }
})

test('a missing plugin, an error response or a stale record leaves the worker with no evidence', async () => {
  const app = await service(() => undefined)
  try {
    const evidence = createReviewerEvidence({ client: app.client })
    assert.equal(
      await evidence({
        session: { id: 's1', location: { directory: '/work' } },
        goal: { id: 'g1', status: 'paused', updatedAt: 1010, reason: REVIEWER_PAUSE_REASON },
      }),
      null,
    )
  } finally {
    await app.close()
  }
})

test('the plugin exposes the same evidence contract through its registered RPC', async () => {
  const hooks = {}
  const store = new Map()
  let goal = { id: 'g1', status: 'active', updatedAt: 990 }
  let handlers
  let now = 1000
  const plugin = createReviewerPlugin({
    classify: () => ({ notBefore: 5000, source: 'codex' }),
    clock: () => now,
  })
  await plugin.setup({
    session: { hook: async (name, callback) => { hooks[name] = callback } },
    storage: {
      get: async key => store.get(key),
      set: async (key, value) => { store.set(key, value) },
      remove: async key => { store.delete(key) },
    },
    rpc: Object.assign(() => ({ get: async () => goal }), { register: async (definition, value) => { handlers = value } }),
  })
  await hooks.generate({
    sessionID: 's1',
    model: { providerID: 'litellm', modelID: 'm' },
    messages: [{ role: 'user', content: [{ type: 'text', text: "Stop acting as the assistant. You are now the reviewer for the session's goal.\n\n..." }] }],
  })
  await hooks['http.response']({
    sessionID: 's1',
    model: { providerID: 'litellm', modelID: 'm' },
    kind: 'generate',
    response: new Response('{"error":{"type":"provider.quota"}}', { status: 429 }),
  })
  await plugin.whenIdle()
  assert.equal(await handlers.get({ sessionID: 's1' }), null, 'the pause is written after the failed request')

  goal = { id: 'g1', status: 'paused', updatedAt: 1010, reason: REVIEWER_PAUSE_REASON }
  now = 1500
  assert.deepEqual(await handlers.get({ sessionID: 's1' }), {
    goalID: 'g1',
    pauseAt: 1010,
    notBefore: 5000,
    source: 'codex',
    observedAt: 1000,
  })
  assert.equal(await handlers.get({ sessionID: 'other' }), null)
})

test('a slow clone body does not delay the response hook, and the real body stays readable', async () => {
  const hooks = {}
  let release
  const gate = new Promise(resolve => { release = resolve })
  const plugin = createReviewerPlugin({ classify: () => null })
  await plugin.setup({
    session: { hook: async (name, callback) => { hooks[name] = callback } },
    storage: { get: async () => undefined, set: async () => {}, remove: async () => {} },
    rpc: Object.assign(() => ({ get: async () => ({ id: 'g', status: 'active', updatedAt: 1 }) }), { register: async () => {} }),
  })
  await hooks.generate({
    sessionID: 's1',
    model: {},
    messages: [{ role: 'user', content: [{ type: 'text', text: "Stop acting as the assistant. You are now the reviewer for the session's goal." }] }],
  })
  const body = new ReadableStream({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode('{"verdict":'))
      await gate
      controller.enqueue(new TextEncoder().encode('"done"}'))
      controller.close()
    },
  })
  const response = new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })
  // A buffered 2xx answer is success and needs no body read, so nothing blocks.
  const returned = hooks['http.response']({ sessionID: 's1', model: {}, kind: 'generate', response })
  assert.equal(returned, undefined)
  release()
  assert.equal(await response.text(), '{"verdict":"done"}')
  await plugin.whenIdle()
})
