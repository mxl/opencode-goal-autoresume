import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, openSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { startIsolated, waitFor } from '../test-support/isolated.mjs'

const executable = process.env.OPENCODE_TEST_EXECUTABLE
const skip = executable ? false : 'set OPENCODE_TEST_EXECUTABLE to an OpenCode 2.4.2 binary to run the isolated acceptance test'

const READY = ['E2E_PRE', 'E2E_MAIN_B', 'E2E_REVIEWER', 'E2E_CODEX']
const CONTROLLED = ['E2E_ARCHIVE', 'E2E_CLEAR']
const KEYS = [...READY, ...CONTROLLED, 'E2E_MANUAL']
const BEHAVIORS = {
  E2E_PRE: { main: 'known', resetSeconds: 12, reviewer: 'done' },
  E2E_MAIN_B: { main: 'known', resetSeconds: 12, reviewer: 'done' },
  E2E_REVIEWER: { main: 'ok', reviewer: 'fail', reviewerResetSeconds: 12 },
  E2E_CODEX: { main: 'codex', resetSeconds: 1, reviewer: 'done' },
  E2E_ARCHIVE: { main: 'known', resetSeconds: 3, reviewer: 'done' },
  E2E_CLEAR: { main: 'known', resetSeconds: 3, reviewer: 'done' },
  E2E_MANUAL: { main: 'ok', reviewer: 'slow-continue' },
}

const repo = fileURLToPath(new URL('..', import.meta.url))
const workerPath = join(repo, 'src/worker.mjs')

// The worker subprocess sees the same scrubbed environment as the isolated server.
function workerEnv(app) {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
    TMPDIR: process.env.TMPDIR ?? '/tmp',
    LANG: process.env.LANG ?? 'en_US.UTF-8',
    HOME: app.home,
    XDG_STATE_HOME: app.state,
    OPENCODE_USAGE_FIXTURE_URL: app.quotaURL,
  }
}

function startWorker(app, logFile, workers) {
  const descriptor = openSync(logFile, 'a')
  const child = spawn(process.execPath, [
    workerPath,
    '--state', join(app.state, 'opencode-goal-autoresume'),
    '--usage', app.usage,
    '--interval', '150',
    '--quota-timeout', '1000',
  ], {
    cwd: repo,
    env: workerEnv(app),
    stdio: ['ignore', descriptor, descriptor],
  })
  closeSync(descriptor)
  workers.push(child)
  return child
}

async function stopWorker(child) {
  if (!child || child.exitCode !== null) return
  child.kill('SIGTERM')
  const force = delay(5_000).then(() => child.kill('SIGKILL'))
  await Promise.race([once(child, 'exit').catch(() => {}), force])
}

async function queue(file) {
  try {
    const value = JSON.parse(await readFile(file, 'utf8'))
    return Array.isArray(value) ? value : []
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

test('isolated OpenCode 2.4.2 resumes every ready native goal after the tested quota reset and restart', { skip }, async () => {
  const app = await startIsolated({ executable, behaviors: BEHAVIORS, repo })
  const workers = []
  const logFile = join(app.root, 'worker.log')
  const queueFile = join(app.state, 'opencode-goal-autoresume', 'queue.json')
  try {
    const sessions = {}
    for (const key of KEYS) sessions[key] = await app.api.create(key)
    await Promise.all(KEYS.map(key => app.api.command(sessions[key], 'goal', `${key} objective`)))
    await waitFor(async () => {
      await app.api.command(sessions.E2E_MANUAL, 'goal', 'pause').catch(() => {})
      const goal = await app.api.goal(sessions.E2E_MANUAL)
      return goal?.status === 'paused' && goal.reason === 'Paused by the user'
    }, { label: 'manual user pause', timeout: 5_000, interval: 100 })

    await waitFor(async () => {
      const goals = await Promise.all(KEYS.filter(key => key !== 'E2E_MANUAL').map(key => app.api.goal(sessions[key])))
      return goals.every(goal => goal?.status === 'paused')
    }, { label: 'paused goal fixtures', timeout: 15_000 })

    const manual = await app.api.goal(sessions.E2E_MANUAL)
    assert.equal(manual?.status, 'paused')
    assert.equal(manual?.reason, 'Paused by the user')

    const initial = {}
    for (const key of KEYS) {
      const goal = await app.api.goal(sessions[key])
      initial[key] = {
        sessionID: sessions[key].id,
        goalID: goal?.id,
        objective: goal?.objective,
        model: await app.api.model(sessions[key]),
      }
      assert.equal(initial[key].sessionID, sessions[key].id)
      assert.deepEqual(initial[key].model, { providerID: 'fixture', id: 'fixture-model', variant: 'fixture-variant' })
    }
    assert.equal(initial.E2E_MANUAL.objective, 'E2E_MANUAL objective')

    const first = startWorker(app, logFile, workers)
    const expectedQueued = [...READY, ...CONTROLLED].map(key => sessions[key].id)
    await waitFor(async () => {
      const entries = await queue(queueFile)
      const ids = new Set(entries.map(entry => entry.sessionID))
      return expectedQueued.every(id => ids.has(id))
    }, { label: 'durable queue receipt', timeout: 10_000 })

    // One owner across processes: a second worker for the same service must be a clean no-op.
    const duplicateLog = join(app.root, 'worker-duplicate.log')
    const duplicate = startWorker(app, duplicateLog, workers)
    const duplicateExit = await Promise.race([
      once(duplicate, 'exit').then(([code]) => code),
      delay(10_000).then(() => null),
    ])
    assert.equal(duplicateExit, 0, 'a duplicate worker exits cleanly instead of resuming in parallel')
    assert.match(await readFile(duplicateLog, 'utf8'), /"event":"worker\.already-running"/)

    await app.api.archive(sessions.E2E_ARCHIVE)
    await app.api.command(sessions.E2E_CLEAR, 'goal', 'clear')
    await waitFor(async () => {
      const entries = await queue(queueFile)
      const ids = new Set(entries.map(entry => entry.sessionID))
      return !ids.has(sessions.E2E_ARCHIVE.id) && !ids.has(sessions.E2E_CLEAR.id) &&
        READY.every(key => ids.has(sessions[key].id))
    }, { label: 'archive and clear cancellation', timeout: 8_000, interval: 100 })

    await stopWorker(first)
    const saved = await queue(queueFile)
    const savedIDs = new Set(saved.map(entry => entry.sessionID))
    assert.ok(READY.every(key => savedIDs.has(sessions[key].id)), 'ready goals survive the worker stop')
    assert.ok(!savedIDs.has(sessions.E2E_ARCHIVE.id), 'archived goal is not queued')
    assert.ok(!savedIDs.has(sessions.E2E_CLEAR.id), 'cleared goal is not queued')
    assert.ok(!savedIDs.has(sessions.E2E_MANUAL.id), 'manual pause is not queued')
    assert.doesNotMatch(JSON.stringify(saved), /E2E_|usage_limit|fixture|password|token/i)

    const second = startWorker(app, logFile, workers)
    await waitFor(async () => {
      const entries = await queue(queueFile)
      return entries.length === READY.length && READY.every(key => entries.some(entry => entry.sessionID === sessions[key].id))
    }, { label: 'queue restored after worker restart', timeout: 5_000 })

    app.releaseQuota()

    await waitFor(async () => {
      const goals = await Promise.all(READY.map(key => app.api.goal(sessions[key])))
      return goals.every(goal => goal?.status === 'complete')
    }, { label: 'ready goals complete after reset', timeout: 25_000 })

    await waitFor(async () => (await queue(queueFile)).length === 0, { label: 'empty queue after completion', timeout: 5_000 })

    for (const key of READY) {
      const goal = await app.api.goal(sessions[key])
      assert.equal(goal.id, initial[key].goalID, `${key} keeps its native goal ID`)
      assert.equal(goal.objective, initial[key].objective, `${key} keeps its objective`)
      assert.equal(goal.status, 'complete')
      assert.deepEqual(await app.api.model(sessions[key]), initial[key].model, `${key} keeps its model`)
      assert.equal(sessions[key].id, initial[key].sessionID)
    }

    const archived = await app.api.goal(sessions.E2E_ARCHIVE)
    assert.equal(archived?.id, initial.E2E_ARCHIVE.goalID)
    assert.equal(archived?.status, 'paused')
    const cleared = await app.api.goal(sessions.E2E_CLEAR)
    assert.equal(cleared, null)
    const manualAfter = await app.api.goal(sessions.E2E_MANUAL)
    assert.equal(manualAfter?.id, initial.E2E_MANUAL.goalID)
    assert.equal(manualAfter?.status, 'paused')
    assert.equal(manualAfter?.reason, 'Paused by the user')

    assert.deepEqual(app.inference.counts('E2E_PRE'), { main: 2, reviewer: 1 })
    assert.deepEqual(app.inference.counts('E2E_MAIN_B'), { main: 2, reviewer: 1 })
    assert.deepEqual(app.inference.counts('E2E_REVIEWER'), { main: 2, reviewer: 2 })
    assert.deepEqual(app.inference.counts('E2E_CODEX'), { main: 2, reviewer: 1 })
    assert.deepEqual(app.inference.counts('E2E_ARCHIVE'), { main: 1, reviewer: 0 })
    assert.deepEqual(app.inference.counts('E2E_CLEAR'), { main: 1, reviewer: 0 })

    const resumedAt = ['E2E_PRE', 'E2E_MAIN_B', 'E2E_REVIEWER'].map(key =>
      Math.max(...app.inference.calls.filter(call => call.key === key && call.kind === 'main').map(call => call.at)))
    assert.ok(Math.max(...resumedAt) - Math.min(...resumedAt) < 3_000, 'ready goals are launched together without a barrier')

    const log = await readFile(logFile, 'utf8')
    assert.match(log, /"event":"recovery\.queued"/)
    assert.match(log, /"event":"recovery\.resume-accepted"/)
    assert.match(log, /"event":"worker\.started"/)
    assert.doesNotMatch(log, /E2E_|usage_limit_reached|insufficient_quota|fixture work completed|fixture-only|isolated-fixture-password|authorization|Bearer/i)
    assert.doesNotMatch(log, /notify|osascript|Notification/i)
    assert.doesNotMatch(await readFile(queueFile, 'utf8'), /E2E_|usage_limit|fixture|password|token/i)

    await stopWorker(second)
  } finally {
    for (const worker of workers) await stopWorker(worker)
    await app.close()
  }
})
