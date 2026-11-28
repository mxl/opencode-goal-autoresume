import * as quota from './quota.mjs'

export const RPC_ID = 'opencode.goal-autoresume'
export const REVIEWER_PREFIX = "Stop acting as the assistant. You are now the reviewer for the session's goal."
export const REVIEWER_PAUSE_REASON = 'The goal stopped after an error'

// Read through the same public goal RPC that the worker uses; only the paused revision is read back.
const GoalDefinition = {
  id: 'opencode.goal',
  methods: {
    get: {
      input: { type: 'object', properties: { sessionID: { type: 'string' } }, required: ['sessionID'], additionalProperties: false },
      output: { anyOf: [{ type: 'object' }, { type: 'null' }] },
    },
  },
  events: {},
}

const Definition = {
  id: RPC_ID,
  methods: {
    get: {
      input: {
        type: 'object',
        properties: { sessionID: { type: 'string' } },
        required: ['sessionID'],
        additionalProperties: false,
      },
      output: {
        anyOf: [
          {
            type: 'object',
            properties: {
              goalID: { type: 'string' },
              pauseAt: { type: 'number' },
              notBefore: { anyOf: [{ type: 'number' }, { type: 'null' }] },
              source: { type: 'string', enum: ['codex', 'go'] },
              observedAt: { type: 'number' },
            },
            required: ['goalID', 'pauseAt', 'notBefore', 'observedAt'],
            additionalProperties: false,
          },
          { type: 'null' },
        ],
      },
    },
  },
  events: {},
}

const STORAGE_PREFIX = `${RPC_ID}:signal:`
const CORRELATION_WINDOW_MS = 30_000
const CLOCK_SKEW_MS = 1_000
const SOURCES = new Set(['codex', 'go'])
// Attempt bookkeeping is in memory only; cap it so a busy server cannot grow it without bound.
const MAX_TRACKED_SESSIONS = 512
const MAX_RETRY_AFTER_MS = 366 * 86400_000

// Ticket 02 supplies the shared classifier. Until that lands the default plugin records nothing,
// so the plugin can be merged and tested independently.
const sharedClassifier = typeof quota.classifyError === 'function' ? quota.classifyError : () => null

/**
 * Server plugin that remembers only a confirmed quota failure of the native goal reviewer.
 * It stores a normalized `{notBefore, source?}` plus the observation time; prompts, raw bodies,
 * headers and tokens never reach storage.
 */
export function createReviewerPlugin({ classify = sharedClassifier, clock = Date.now, maxBodyBytes = 16 * 1024, timeoutMs = 2_000 } = {}) {
  const tasks = new Set()
  const track = run => {
    let started
    try {
      started = run()
    } catch {
      started = undefined
    }
    const settled = Promise.resolve(started).catch(() => {}).finally(() => tasks.delete(settled))
    tasks.add(settled)
    return settled
  }
  return {
    id: RPC_ID,
    // Test/observability seam only: resolves when detached inspections finish.
    async whenIdle() {
      while (tasks.size) await Promise.allSettled([...tasks])
    },
    async setup(ctx) {
      const pending = new Map()
      const epochs = new Map()
      // All storage mutations for a session run one at a time and re-check the latest attempt/observation,
      // so an older detached inspection can never overwrite or resurrect newer evidence.
      const queues = new Map()
      const serial = (sessionID, run) => {
        const previous = queues.get(sessionID) ?? Promise.resolve()
        const next = previous.then(run, run)
        queues.set(sessionID, next.catch(() => {}))
        return next.finally(() => { if (queues.get(sessionID) === next) queues.delete(sessionID) })
      }
      // Refresh a session's position and evict the oldest bookkeeping once the cap is exceeded.
      const touch = sessionID => {
        const epoch = epochs.get(sessionID)
        if (epoch === undefined) return
        epochs.delete(sessionID)
        epochs.set(sessionID, epoch)
        while (epochs.size > MAX_TRACKED_SESSIONS) {
          const oldest = epochs.keys().next().value
          pending.delete(oldest)
          queues.delete(oldest)
          epochs.delete(oldest)
        }
      }

      // `pending` belongs to the generate hook and is never touched here: a clear from a newer attempt must
      // not erase the attempt record the next response needs.
      const clear = (sessionID, epoch) => serial(sessionID, async () => {
        if (epoch !== undefined && epochs.get(sessionID) !== epoch) return false
        await safe(() => ctx.storage.remove(STORAGE_PREFIX + sessionID))
        return true
      })

      await ctx.session.hook('generate', event => {
        const epoch = (epochs.get(event.sessionID) ?? 0) + 1
        epochs.set(event.sessionID, epoch)
        pending.delete(event.sessionID)
        touch(event.sessionID)
        if (!isReviewer(event)) return
        // A new reviewer attempt supersedes an earlier reviewer failure in this session, so an old
        // failure can never be attributed to a later unrelated pause.
        void track(() => clear(event.sessionID, epoch))
        // Read the active revision in the background: it must not delay the reviewer request itself.
        const goal = safe(() => withTimeout(ctx.rpc(GoalDefinition).get({ sessionID: event.sessionID }), timeoutMs))
        pending.set(event.sessionID, { model: event.model, goal, epoch, sequence: 0 })
      })

      await ctx.session.hook('http.response', event => {
        const attempt = pending.get(event.sessionID)
        if (!attempt || event.kind !== 'generate') return
        // A retry of the same request produces several responses; only the latest observation counts.
        const sequence = ++attempt.sequence
        // Detached so collection can never delay or break the real model stream. The attempt stays
        // pending so a retry of the same reviewer request can still clear an earlier failure.
        void track(() => inspect(event, attempt, sequence))
      })

      async function inspect(event, attempt, sequence) {
        const occurredAt = clock()
        const bounded = await boundedBody(event.response, { maxBodyBytes, timeoutMs, now: occurredAt })
        if (epochs.get(event.sessionID) !== attempt.epoch || attempt.sequence !== sequence) return
        // Unknown (uncloneable, oversized or stalled body) leaves any earlier record as it was.
        if (bounded === null) return
        // A successful reviewer answer makes any earlier failed attempt obsolete.
        if (bounded === SUCCESS) return void (await clear(event.sessionID, attempt.epoch))
        const error = structuralError(bounded, occurredAt)
        if (!error) return void (await clear(event.sessionID, attempt.epoch))
        const signal = normalizeSignal(await Promise.resolve(classify(error, attempt.model, occurredAt)).catch(() => null))
        if (epochs.get(event.sessionID) !== attempt.epoch || attempt.sequence !== sequence) return
        if (!signal) return void (await clear(event.sessionID, attempt.epoch))
        const goal = await safe(() => Promise.resolve(attempt.goal))
        // Without the exact active revision observed at failure time, nothing can be bound later.
        if (!goal || typeof goal.id !== 'string' || !Number.isFinite(goal.updatedAt)) return
        // Serialized with any newer clear/write; the latest-observation check runs inside the queue.
        await serial(event.sessionID, async () => {
          if (epochs.get(event.sessionID) !== attempt.epoch || attempt.sequence !== sequence) return
          await safe(() => ctx.storage.set(STORAGE_PREFIX + event.sessionID, {
            goalID: goal.id,
            revision: goal.updatedAt,
            notBefore: signal.notBefore,
            ...(signal.source ? { source: signal.source } : {}),
            observedAt: occurredAt,
            epoch: attempt.epoch,
          }))
        })
      }

      await ctx.rpc.register(Definition, {
        get: async input => {
          const sessionID = input.sessionID
          const key = STORAGE_PREFIX + sessionID
          const record = await safe(() => ctx.storage.get(key))
          if (!record || !Number.isFinite(record.observedAt)) return null
          // A worker read that raced a newer reviewer attempt must not resurrect the older signal. After a
          // plugin restart the epoch map is empty, so the record is kept and the pause correlation decides.
          if (epochs.has(sessionID) && epochs.get(sessionID) !== record.epoch) {
            await clear(sessionID, epochs.get(sessionID))
            return null
          }
          let goal
          try {
            goal = await withTimeout(ctx.rpc(GoalDefinition).get({ sessionID }), timeoutMs)
          } catch {
            return null
          }
          const verdict = correlate(record, goal)
          // A pause that is not this reviewer failure means the record is irrelevant; an active same-revision
          // goal is only pending because the idle hook writes the pause after the request fails.
          if (verdict !== 'current') {
            if (verdict === 'irrelevant') await safe(() => ctx.storage.remove(key))
            return null
          }
          return {
            goalID: goal.id,
            pauseAt: goal.updatedAt,
            notBefore: record.notBefore,
            ...(record.source ? { source: record.source } : {}),
            observedAt: record.observedAt,
          }
        },
      })
    },
  }
}

// The plugin pauses with this exact reason only when the reviewer threw; execution failures use
// `The session failed: ...`. `current` needs the same goal revision that failed, a pause that
// happened after it in the window, and this exact reason.
function correlate(record, goal) {
  if (!goal || typeof goal.id !== 'string') return 'unknown'
  if (record.goalID !== goal.id) return 'irrelevant'
  if (!Number.isFinite(record.revision)) return 'irrelevant'
  // A newer revision armed the goal again or a user changed it: the old failure cannot authorize it.
  if (goal.updatedAt < record.revision) return 'irrelevant'
  if (goal.status === 'active' && goal.updatedAt === record.revision) return 'pending'
  if (goal.status !== 'paused') return 'irrelevant'
  if (goal.reason !== REVIEWER_PAUSE_REASON) return 'irrelevant'
  if (!Number.isFinite(goal.updatedAt)) return 'unknown'
  if (goal.updatedAt < record.observedAt - CLOCK_SKEW_MS) return 'irrelevant'
  if (goal.updatedAt - record.observedAt > CORRELATION_WINDOW_MS) return 'irrelevant'
  return 'current'
}

// The goal plugin sends the judge prompt as the last user message through `ctx.session.generate`;
// the host tags that request `kind: "generate"`. The buffered generate path uses HTTP even when the
// primary session runs over WebSocket, so only `http.response` is observed and no WS hook is needed.
function isReviewer(event) {
  const last = event?.messages?.at(-1)
  if (!last || last.role !== 'user' || !Array.isArray(last.content)) return false
  const first = last.content[0]
  return first?.type === 'text' && typeof first.text === 'string' && first.text.startsWith(REVIEWER_PREFIX)
}

/**
 * Clones and reads at most `maxBodyBytes`, so the real stream is never consumed and collection can
 * never fail normal work. Returns null when there is nothing to inspect: a buffered 2xx answer, an
 * oversized body, a missing body or a read that does not finish in time.
 */
async function boundedBody(response, { maxBodyBytes, timeoutMs, now }) {
  if (!response || typeof response.clone !== 'function') return null
  const contentType = response.headers?.get?.('content-type') ?? ''
  const streaming = contentType.includes('text/event-stream')
  // HTTP 200 alone is not proof of success when the provider reports a terminal error frame in a stream.
  if (response.status >= 200 && response.status < 300 && !streaming) return SUCCESS
  let clone
  try {
    clone = response.clone()
  } catch {
    return null
  }
  const body = await readAtMost(clone, maxBodyBytes, timeoutMs)
  if (body === null) return null
  return { status: response.status, body, streaming, retryAfterMs: retryAfterHeader(response.headers, now) }
}

// A Retry-After header is either delay-seconds or an HTTP-date. Anything else (negative, zero, non-numeric,
// a date in the past, an absurd far future) is discarded rather than guessed at.
function retryAfterHeader(headers, occurredAt) {
  const value = headers?.get?.('retry-after')
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const text = value.trim()
  if (/^\d+$/.test(text)) {
    const seconds = Number(text)
    const ms = seconds * 1000
    if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_RETRY_AFTER_MS) return undefined
    return ms
  }
  // HTTP-date (RFC 7231). Reject impossible dates: Date.parse rolls some of them over silently.
  if (!/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(text)) return undefined
  const at = Date.parse(text)
  if (!Number.isFinite(at) || !Number.isFinite(occurredAt)) return undefined
  const ms = at - occurredAt
  if (ms <= 0 || ms > MAX_RETRY_AFTER_MS) return undefined
  return ms
}

async function readAtMost(response, maxBodyBytes, timeoutMs) {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const decoder = new TextDecoder()
  let text = ''
  let timer
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => resolve(TIMEOUT), timeoutMs)
  })
  try {
    while (true) {
      const step = await Promise.race([reader.read(), timeout])
      if (step === TIMEOUT) {
        void reader.cancel().catch(() => {})
        return null
      }
      if (step.done) break
      text += decoder.decode(step.value, { stream: true })
      if (Buffer.byteLength(text) > maxBodyBytes) {
        void reader.cancel().catch(() => {})
        return null
      }
    }
    text += decoder.decode()
    return text
  } catch {
    return null
  } finally {
    clearTimeout(timer)
    try { reader.releaseLock() } catch {}
  }
}

const TIMEOUT = Symbol('timeout')
const SUCCESS = Symbol('success')

// Runs an ancillary read and converts any throw or rejection to `undefined`.
function safe(run) {
  try {
    return Promise.resolve(run()).catch(() => undefined)
  } catch {
    return Promise.resolve(undefined)
  }
}

// Bounds any ancillary read so a slow RPC cannot hold an OpenCode hook or the evidence RPC open.
function withTimeout(promise, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), timeoutMs)
    Promise.resolve(promise).then(
      value => {
        clearTimeout(timer)
        resolve(value)
      },
      error => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

/**
 * Compact allowlisted error for the shared classifier: no headers, no secrets, bounded body.
 * Accepts the pinned Chat Completions error shape `{error: {message, code?, type?}}` both as a
 * plain body and as a terminal SSE `data:` frame. A numeric `code` is the HTTP status; a string
 * code stays available only through the raw JSON body the classifier reads.
 */
function structuralError({ status, body, streaming, retryAfterMs: headerHint }, occurredAt) {
  const value = streaming ? terminalFrame(body) : parseJson(body)
  const raw = value?.error ?? value?.response?.error
  if (!raw || typeof raw !== 'object') {
    return status >= 400 ? { type: 'provider.http', message: '', status, response: { body } } : null
  }
  // The response header is authoritative over a body hint when it carries a valid value.
  const retryAfterMs = headerHint ?? resetHint({ ...raw, ...(value?.response ?? {}) }, occurredAt)
  const code = httpStatus(raw.code, raw.status, value?.status, status >= 400 ? status : undefined)
  return {
    type: typeof raw.type === 'string' ? raw.type : 'provider.unknown',
    // One bounded copy of the untrusted error lives in `response.body`; the classifier reads it there.
    // Keeping `message` empty stops the text being duplicated into its fallback section.
    message: '',
    ...(code === undefined ? {} : { status: code }),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    response: { body: JSON.stringify(raw) },
  }
}

function httpStatus(...candidates) {
  for (const candidate of candidates) {
    if (typeof candidate !== 'number' && typeof candidate !== 'string') continue
    const value = Number(candidate)
    if (Number.isFinite(value) && value >= 100 && value <= 599) return value
  }
  return undefined
}

function terminalFrame(body) {
  let found
  for (const line of body.split('\n')) {
    if (!line.startsWith('data:')) continue
    const data = line.slice(5).trim()
    if (!data || data === '[DONE]') continue
    const value = parseJson(data)
    if (value && (value.error || value.response?.error)) found = value
  }
  return found
}

function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function resetHint(error, occurredAt) {
  if (Number.isFinite(error.retryAfterMs) && error.retryAfterMs >= 0) return error.retryAfterMs
  if (Number.isFinite(error.resets_in_seconds) && error.resets_in_seconds >= 0) return error.resets_in_seconds * 1000
  if (Number.isFinite(error.reset_seconds) && error.reset_seconds >= 0) return error.reset_seconds * 1000
  if (Number.isFinite(error.resets_at)) {
    const at = error.resets_at > 1e12 ? error.resets_at : error.resets_at * 1000
    return Math.max(0, at - occurredAt)
  }
  return undefined
}

function normalizeSignal(signal) {
  if (!signal || typeof signal !== 'object') return null
  if (!(signal.notBefore === null || (Number.isFinite(signal.notBefore) && signal.notBefore >= 0))) return null
  if (signal.source !== undefined && !SOURCES.has(signal.source)) return null
  return { notBefore: signal.notBefore, ...(signal.source ? { source: signal.source } : {}) }
}

/**
 * Worker-side reader: asks the plugin for the signal bound to the exact goal pause.
 * Accepts any client with `request` (the worker's `OpenCode` client). Returns only
 * `{notBefore, source?}`; transport, plugin absence or any shape problem is "unknown" (null).
 */
export function createReviewerEvidence({ client, directory } = {}) {
  return async function evidence({ session, goal } = {}) {
    const sessionID = session?.id
    const location = session?.location?.directory ?? directory
    if (!client?.request || !sessionID || !location) return null
    if (!goal || typeof goal.id !== 'string' || !Number.isFinite(goal.updatedAt)) return null
    if (goal.status !== 'paused' || goal.reason !== REVIEWER_PAUSE_REASON) return null
    let output
    try {
      output = (await client.request(`/api/rpc/${RPC_ID}/get`, {
        method: 'POST',
        query: { 'location[directory]': location },
        body: { input: { sessionID } },
      }))?.output
    } catch {
      return null
    }
    if (!output || typeof output !== 'object') return null
    if (output.goalID !== goal.id || output.pauseAt !== goal.updatedAt) return null
    return normalizeSignal(output)
  }
}

// Loading this file as an OpenCode server plugin uses the shared classifier. Ticket 05 places it;
// no configuration or service is changed by this module.
export default createReviewerPlugin()
