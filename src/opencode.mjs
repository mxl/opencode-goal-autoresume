import { open } from 'node:fs/promises'
import { constants } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const EVENT_TYPES = [
  'session.execution.failed',
  'rpc.opencode.goal.changed',
  'session.archived',
  'session.deleted',
  'session.step.ended',
]

export const registrationPath = () => join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'opencode', 'service.json')

export class OpenCode {
  constructor({ url, password, fetch = globalThis.fetch }) {
    const base = new URL(url)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname) || base.protocol !== 'http:') throw new Error('Expected a local HTTP service')
    this.url = base
    this.fetch = fetch
    this.headers = password === undefined ? {} : { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` }
  }
  static async discover({ file = registrationPath(), fetch = globalThis.fetch } = {}) {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
    let info
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error('Unsafe service registration')
      info = JSON.parse(await handle.readFile('utf8'))
    } finally { await handle.close() }
    const client = new OpenCode({ ...info, fetch })
    const health = await client.request('/api/info')
    if (health.pid !== info.pid || health.version !== info.version || health.version !== '2.4.2') throw new Error('Incompatible or stale service registration')
    return client
  }
  async request(path, { method = 'GET', body, query, signal } = {}) {
    const url = new URL(path, this.url)
    for (const [key, value] of Object.entries(query ?? {})) {
      for (const item of Array.isArray(value) ? value : [value]) url.searchParams.append(key, item)
    }
    const headers = { ...this.headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }
    const timeout = AbortSignal.timeout(10_000)
    const response = await this.fetch(url, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: 'error' })
    if (!response.ok) throw new Error(`OpenCode HTTP ${response.status}`)
    if (response.status === 204) return
    return response.json()
  }
  async session(id) { return (await this.request(`/api/session/${encodeURIComponent(id)}`)).data }
  async active() { return (await this.request('/api/session/active')).data }
  async goal(id, directory) {
    if (!directory) throw new Error('Goal location is required')
    return (await this.request('/api/rpc/opencode.goal/get', { method: 'POST', query: { 'location[directory]': directory }, body: { input: { sessionID: id } } })).output
  }
  async sessions(cursor) { return this.request('/api/session', { query: cursor ? { cursor } : { archived: 'false', order: 'desc', limit: '100' } }) }
  // Assistant-only pages reduce prompt exposure and let the caller recover the failing model. `order` is only
  // valid on the first page; later pages follow the opaque cursor with the same filter.
  async messages(id, { cursor, type, order = 'desc', limit = 200 } = {}) {
    const query = { limit: String(limit), ...(type ? { type } : {}) }
    if (cursor) query.cursor = cursor
    else query.order = order
    return this.request(`/api/session/${encodeURIComponent(id)}/message`, { query })
  }
  async resume(id) { return this.request(`/api/session/${encodeURIComponent(id)}/command`, { method: 'POST', body: { name: 'goal', text: 'resume' } }) }
  async *events({ signal } = {}) {
    const url = new URL('/api/event', this.url)
    // Execution failures and goal changes create/refresh a pause; archive, deletion and a real step end it.
    for (const type of EVENT_TYPES) url.searchParams.append('types', type)
    const response = await this.fetch(url, { headers: this.headers, signal, redirect: 'error' })
    if (!response.ok || !response.body) throw new Error(`OpenCode event HTTP ${response.status}`)
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = '', data = []
    try {
      while (true) {
        const part = await reader.read()
        buffer += decoder.decode(part.value, { stream: !part.done })
        let index
        while ((index = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, index).replace(/\r$/, '')
          buffer = buffer.slice(index + 1)
          if (line === '') {
            if (data.length) yield JSON.parse(data.join('\n'))
            data = []
          } else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
        }
        if (part.done) break
      }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
  }
}
