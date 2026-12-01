import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EVENT_TYPES, OpenCode } from '../src/opencode.mjs'

test('discovery ignores version numbers but rejects a stale service PID', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'goal-discovery-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, 'service.json')
  await writeFile(file, JSON.stringify({ url: 'http://127.0.0.1:1234', pid: 123, version: '2.4.2' }), { mode: 0o600 })

  const fetch = async () => Response.json({ pid: 123, version: '2.4.3' })
  assert.ok(await OpenCode.discover({ file, fetch }))
  await assert.rejects(OpenCode.discover({ file, fetch: async () => Response.json({ pid: 456 }) }), /Stale service registration/)
})

test('native V2 calls use authentication, explicit goal location and command', async () => {
  const requests = []
  const fetch = async (url, init) => {
    requests.push([new URL(url), init])
    if (requests.length === 1) return Response.json({ output: { id: 'g' } })
    if (requests.length === 2) return Response.json({ data: {} })
    return new Response(null, { status: 204 })
  }
  const client = new OpenCode({ url: 'http://127.0.0.1:1234', password: 'secret', fetch })
  assert.deepEqual(await client.goal('s', '/a b'), { id: 'g' })
  await client.active()
  await client.resume('s')
  assert.equal(requests[0][0].pathname, '/api/rpc/opencode.goal/get')
  assert.equal(requests[0][0].searchParams.get('location[directory]'), '/a b')
  assert.deepEqual(JSON.parse(requests[0][1].body), { input: { sessionID: 's' } })
  assert.equal(requests[1][0].pathname, '/api/session/active')
  assert.deepEqual(JSON.parse(requests[2][1].body), { name: 'goal', text: 'resume' })
  assert.equal(requests[0][1].headers.authorization, `Basic ${Buffer.from('opencode:secret').toString('base64')}`)
})

test('SSE parses split frames, comments and subscribed native event types', async () => {
  const chunks = [': keepalive\r\ndata: {"type":"session.exec', 'ution.failed","data":{"sessionID":"s"}}\r\n\r\ndata: {"type":"rpc.opencode.goal.changed",', '"data":{"sessionID":"s"}}\n\n']
  let request
  const fetch = async (url, init) => {
    request = [new URL(url), init]
    return new Response(new ReadableStream({ start(controller) { for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk)); controller.close() } }))
  }
  const client = new OpenCode({ url: 'http://localhost:1', password: 'x', fetch })
  const events = []
  for await (const event of client.events()) events.push(event.type)
  assert.deepEqual(events, ['session.execution.failed', 'rpc.opencode.goal.changed'])
  assert.deepEqual(request[0].searchParams.getAll('types'), EVENT_TYPES)
  for (const type of ['session.archived', 'session.deleted', 'session.step.ended']) assert.ok(EVENT_TYPES.includes(type))
  assert.ok(request[1].headers.authorization)
})
