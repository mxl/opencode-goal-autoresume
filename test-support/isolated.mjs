import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { REVIEWER_PAUSE_REASON, REVIEWER_PREFIX } from '../src/reviewer.mjs'

export const PASSWORD = 'isolated-fixture-password'
const AUTH = `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString('base64')}`

export async function fixtureRegistration(stateHome, info, url) {
  const directory = join(stateHome, 'opencode')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const file = join(directory, 'service.json')
  await writeFile(file, JSON.stringify({ id: 'fixture', version: info.version, url, pid: info.pid, password: PASSWORD }), { mode: 0o600 })
  return file
}

function sse(res, model, content) {
  const chunk = (delta, finish = null) => `data: ${JSON.stringify({
    id: 'fixture-completion',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  res.write(chunk({ role: 'assistant', content }))
  res.write(chunk({}, 'stop'))
  res.write('data: [DONE]\n\n')
  res.end()
}

function completion(res, model, content) {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({
    id: 'fixture-completion',
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  }))
}

function failure(res, { message, type, code, resetSeconds }) {
  res.writeHead(429, {
    'content-type': 'application/json',
    'retry-after': String(resetSeconds),
    'x-should-retry': 'false',
  })
  res.end(JSON.stringify({ error: { message, type, code } }))
}

const knownFailure = resetSeconds => ({
  message: `usage_limit_reached resets_in_seconds=${resetSeconds}`,
  type: 'rate_limit_error',
  code: 'rate_limit_exceeded',
  resetSeconds,
})

const codexFailure = resetSeconds => ({
  message: `insufficient_quota. Fallback to cliproxy/fixture-codex: {"type":"usage_limit_reached","resets_in_seconds":${resetSeconds}}`,
  type: 'insufficient_quota',
  code: 'insufficient_quota',
  resetSeconds,
})

function createInference(behaviors) {
  const calls = []
  const attempts = new Map()
  const state = key => {
    if (!attempts.has(key)) attempts.set(key, { main: 0, reviewer: 0 })
    return attempts.get(key)
  }
  const keys = Object.keys(behaviors).sort((a, b) => b.length - a.length)
  const server = createServer(async (req, res) => {
    let text = ''
    for await (const chunk of req) text += chunk
    const url = new URL(req.url, 'http://local')
    if (url.pathname.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'fixture-model', object: 'model' }] }))
      return
    }
    let body
    try { body = text ? JSON.parse(text) : {} } catch { body = {} }
    const model = body.model ?? 'fixture-model'
    const last = body.messages?.at(-1)
    const content = typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content ?? '')
    const key = keys.find(candidate => content.includes(candidate))
    const reviewer = content.includes(REVIEWER_PREFIX)
    const behavior = behaviors[key]
    if (!behavior) {
      if (body.stream === false) return completion(res, model, 'fixture standby response')
      return sse(res, model, 'fixture standby response')
    }
    const counts = state(key)
    calls.push({ key, kind: reviewer ? 'reviewer' : 'main', at: Date.now(), model })
    if (reviewer) {
      counts.reviewer++
      if (behavior.reviewer === 'fail' && counts.reviewer === 1) {
        const reset = behavior.reviewerResetSeconds ?? behavior.resetSeconds ?? 12
        return failure(res, knownFailure(reset))
      }
      if (behavior.reviewer === 'continue') {
        return sse(res, model, JSON.stringify({ verdict: 'continue', reason: 'fixture work remains', next_step: 'finish fixture work' }))
      }
      if (behavior.reviewer === 'slow-continue') {
        await delay(1_500)
        return sse(res, model, JSON.stringify({ verdict: 'continue', reason: 'fixture work remains', next_step: 'finish fixture work' }))
      }
      return sse(res, model, JSON.stringify({ verdict: 'done', reason: 'fixture evidence is complete' }))
    }
    counts.main++
    if (behavior.main === 'known' && counts.main === 1) return failure(res, knownFailure(behavior.resetSeconds ?? 12))
    if (behavior.main === 'codex' && counts.main === 1) return failure(res, codexFailure(behavior.resetSeconds ?? 1))
    return sse(res, model, 'fixture work completed')
  })
  return {
    server,
    calls,
    counts: key => ({ ...(attempts.get(key) ?? { main: 0, reviewer: 0 }) }),
  }
}

function createQuota() {
  let clipReady = false
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://local')
    res.writeHead(200, { 'content-type': 'application/json' })
    if (url.pathname === '/cliproxy') {
      // A fresh, readable, blocked status: the route is configured but has no quota window yet. This is
      // positive proof of a block, unlike an unreadable collector, so the worker waits for the release.
      if (!clipReady) return res.end(JSON.stringify({
        ok: true,
        accounts: [{
          source: 'live',
          observedAt: new Date().toISOString(),
          disabled: false,
          blocked: false,
          cooldowns: 0,
          usageLimited: true,
          windows: [{ left: 0 }],
        }],
      }))
      return res.end(JSON.stringify({
        ok: true,
        accounts: [{
          source: 'live',
          observedAt: new Date().toISOString(),
          disabled: false,
          blocked: false,
          cooldowns: 0,
          usageLimited: false,
          windows: [{ left: 80 }],
        }],
      }))
    }
    if (url.pathname === '/go') {
      return res.end(JSON.stringify({
        ok: true,
        rolling: { left: 80, limited: false },
        weekly: { left: 60, limited: false },
        monthly: { left: 40, limited: false },
      }))
    }
    res.writeHead(404).end()
  })
  return { server, release: () => { clipReady = true } }
}

export async function startIsolated({ executable, behaviors, repo }) {
  if (!executable) throw new Error('An OpenCode executable is required')
  const root = await mkdtemp(join(tmpdir(), 'goal-autoresume-e2e-'))
  const home = join(root, 'home'), config = join(root, 'config'), data = join(root, 'data')
  const state = join(root, 'state'), cache = join(root, 'cache'), work = join(root, 'work')
  const usage = join(root, 'usage')
  await Promise.all([home, config, data, state, cache, work, usage].map(directory => mkdir(directory, { recursive: true })))

  const inference = createInference(behaviors)
  const quota = createQuota()
  await new Promise(resolve => inference.server.listen(0, '127.0.0.1', resolve))
  await new Promise(resolve => quota.server.listen(0, '127.0.0.1', resolve))
  const inferenceURL = `http://127.0.0.1:${inference.server.address().port}/v1`
  const quotaURL = `http://127.0.0.1:${quota.server.address().port}`

  await writeFile(join(usage, 'package.json'), '{"type":"module"}')
  await writeFile(join(usage, 'config.js'), 'export function loadConfig() { return { config: { cliproxyapi: { enabled: true }, opencodeGo: { enabled: true } } } }')
  await writeFile(join(usage, 'collectors.js'), `const base = process.env.OPENCODE_USAGE_FIXTURE_URL
export function createCollectors() {
  const get = async path => {
    const response = await fetch(base + path, { signal: AbortSignal.timeout(1000) })
    if (!response.ok) throw new Error('fixture quota unavailable')
    return response.json()
  }
  return { fetchGo: () => get('/go'), fetchClipProxy: () => get('/cliproxy') }
}`)

  await mkdir(join(config, 'opencode', 'plugins'), { recursive: true })
  const reviewer = fileURLToPath(new URL('../src/reviewer.mjs', import.meta.url))
  await symlink(reviewer, join(config, 'opencode', 'plugins', 'goal-autoresume.js'))
  await writeFile(join(config, 'opencode', 'opencode.json'), JSON.stringify({
    update: 'disable',
    share: 'disabled',
    snapshots: false,
    formatter: false,
    lsp: false,
    model: 'fixture/fixture-model',
    provider: {
      fixture: {
        name: 'Fixture provider',
        npm: '@ai-sdk/openai-compatible',
        options: { baseURL: inferenceURL, apiKey: 'fixture-only' },
        models: {
          'fixture-model': {
            name: 'Fixture model',
            tool_call: true,
            limit: { context: 100000, output: 10000 },
          },
        },
      },
    },
  }))

  const port = 41000 + Math.floor(Math.random() * 4000)
  const base = `http://127.0.0.1:${port}`
  const environment = {
    // A deliberately minimal environment: OS basics only, plus the isolated roots and fixture values. Real
    // provider credentials, OPENCODE_* settings, SSH agent/socket and MCP configuration never leak in.
    PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    LANG: process.env.LANG ?? 'en_US.UTF-8',
    HOME: home,
    XDG_CONFIG_HOME: config,
    XDG_DATA_HOME: data,
    XDG_STATE_HOME: state,
    XDG_CACHE_HOME: cache,
    OPENCODE_PASSWORD: PASSWORD,
  }
  const child = spawn(executable, ['serve', '--hostname', '127.0.0.1', '--port', String(port)], {
    env: environment,
    cwd: work,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  child.stdout.resume()

  const request = async (path, { method = 'GET', body, query } = {}) => {
    const url = new URL(path, base)
    for (const [key, value] of Object.entries(query ?? {})) url.searchParams.append(key, value)
    const response = await fetch(url, {
      method,
      headers: { authorization: AUTH, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      let tag = ''
      try {
        const value = JSON.parse(text)
        tag = [value._tag, value.kind, value.field].filter(Boolean).join(': ')
      } catch {}
      throw new Error(`${method} ${path} returned ${response.status}${tag ? ` (${tag})` : ''}`)
    }
    if (response.status === 204) return undefined
    return response.json()
  }

  let info, registration
  try {
    await waitFor(async () => {
      info = await request('/api/info')
      return info?.version === '2.4.2' && Number.isFinite(info.pid)
    }, { label: 'OpenCode /api/info', timeout: 20_000, interval: 100 })
    registration = await fixtureRegistration(state, info, base)
    await waitFor(async () => {
      const output = await request('/api/rpc/opencode.goal-autoresume/get', {
        method: 'POST',
        query: { 'location[directory]': work },
        body: { input: { sessionID: 'ses_fixture_probe' } },
      }).catch(() => undefined)
      return output?.output === null
    }, { label: 'reviewer plugin RPC', timeout: 20_000, interval: 100 })
    await waitFor(async () => {
      const models = await request('/api/model', { query: { 'location[directory]': work } }).catch(() => undefined)
      return Array.isArray(models?.data) && models.data.some(model => model?.id === 'fixture-model' && model?.providerID === 'fixture')
    }, { label: 'fixture model', timeout: 20_000, interval: 100 })
  } catch (error) {
    child.kill('SIGKILL')
    inference.server.closeAllConnections(); inference.server.close()
    quota.server.closeAllConnections(); quota.server.close()
    await rm(root, { recursive: true, force: true })
    throw new Error(`${error.message}${stderr ? ` (isolated server stderr present)` : ''}`)
  }

  const location = session => ({ 'location[directory]': session.directory })
  const api = {
    request,
    async create(title) {
      const { data } = await request('/api/session', { method: 'POST', body: { title, location: { directory: work } } })
      return { id: data.id, directory: data.location.directory, title }
    },
    async command(session, name, text) {
      return request(`/api/session/${encodeURIComponent(session.id)}/command`, {
        method: 'POST',
        query: location(session),
        body: { name, text },
      })
    },
    async goal(session) {
      return (await request('/api/rpc/opencode.goal/get', {
        method: 'POST',
        query: location(session),
        body: { input: { sessionID: session.id } },
      })).output
    },
    async archive(session) {
      await request(`/api/session/${encodeURIComponent(session.id)}`, { method: 'PATCH', body: { archived: true } })
    },
    async messages(session) {
      return (await request(`/api/session/${encodeURIComponent(session.id)}/message`, {
        query: { limit: '20', order: 'desc' },
      })).data
    },
    async model(session) {
      const messages = await api.messages(session)
      const assistant = messages.find(message => message?.type === 'assistant' && message.model)
      return assistant?.model
    },
    async session(session) {
      return (await request(`/api/session/${encodeURIComponent(session.id)}`)).data
    },
  }

  return {
    root, home, work, state, usage, base, info, registration, quotaURL,
    api, inference, quota,
    releaseQuota: quota.release,
    close: async () => {
      if (child.exitCode === null) {
        child.kill('SIGTERM')
        await Promise.race([once(child, 'exit').catch(() => {}), delay(5_000).then(() => child.kill('SIGKILL'))])
      }
      inference.server.closeAllConnections(); inference.server.close()
      quota.server.closeAllConnections(); quota.server.close()
      await rm(root, { recursive: true, force: true })
    },
  }
}

export async function waitFor(check, { label, timeout = 15_000, interval = 100, debug } = {}) {
  const deadline = Date.now() + timeout
  let last
  while (Date.now() < deadline) {
    try {
      last = await check()
      if (last) return last
    } catch (error) { last = error }
    await delay(interval)
  }
  const detail = last instanceof Error ? last.message : ''
  const extra = debug ? ` ${JSON.stringify(await Promise.all(debug.map(async file => { try { return (await readFile(file, 'utf8')).slice(-400) } catch { return 'unreadable' } })))}` : ''
  throw new Error(`Timed out waiting for ${label}${detail ? `: ${detail}` : ''}${extra}`)
}
