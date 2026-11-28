const MAX_TEXT = 65536
const CORRELATION_WINDOW = 30_000
const HARD = /insufficient[_ -]quota|billing|payment|balance|unauthori[sz]ed|invalid.api.key|context.{0,20}(length|window|overflow)/i
// Plain "429" or prose "rate limit" is not enough; a named limit code or pinned provider wording is.
const CONFIRMED = /usage[_ -]?limit[_ -]?(?:reached|exceeded)|rate[_ -]?limit[_ -]?(?:reached|exceeded)|limit_reached|GoUsageLimitError|BudgetLimitError|FreeUsageLimitError|model_cooldown|subscription limit reached|session limit/i
// Explicit resettable windows may schedule from their type alone. Everything else, including the generic
// `provider.rate-limit` bucket and the plugin's untyped `provider.unknown`, needs provider wording.
const WINDOW_TYPES = new Set(['provider.go-limit', 'provider.free-limit', 'provider.budget-limit', 'provider.chatgpt-limit'])
const TYPES = new Set(['provider.rate-limit', ...WINDOW_TYPES])
// These types never represent a resettable quota, whatever status or prose they carry.
const HARD_TYPES = new Set([
  'provider.auth', 'provider.content-filter', 'provider.invalid-request', 'provider.unsupported-operation',
  'provider.no-route', 'provider.transport', 'provider.internal', 'provider.invalid-output', 'provider.timeout',
  'provider.http', 'provider.chatgpt-workspace-limit',
])
// Authentication, policy and unsupported-payload statuses are user-actionable, not scheduled. 402 is handled
// separately: a recognized resettable window is still recoverable, generic prose is not.
const HARD_STATUS = new Set([401, 403, 407, 413, 422])

function reset(text, error, occurredAt) {
  const times = []
  const relative = error?.retryAfterMs
  // A zero or negative delay is not a reset time: it must not cause an immediate retry loop.
  if (Number.isFinite(relative) && relative > 0 && Number.isFinite(occurredAt) && Number.isFinite(occurredAt + relative)) times.push(occurredAt + relative)
  for (const match of text.matchAll(/\b(resets_at|reset_at|resets_in_seconds|reset_seconds|reset_after_seconds)\b["'\s:=]+(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)|\d+(?:\.\d+)?(?:e[+-]?\d+)?)(?=$|[\s"',}\]])/gi)) {
    const key = match[1].toLowerCase(), value = match[2]
    const number = Number(value)
    const absolute = key.endsWith('_at')
    const at = absolute ? (Number.isNaN(number) ? Date.parse(value) : number * (number < 1e11 ? 1000 : 1)) : occurredAt + number * 1000
    if ((number > 0 || (absolute && Number.isNaN(number))) && Number.isFinite(at) && at > 0 && (!Number.isFinite(occurredAt) || at > occurredAt)) times.push(at)
  }
  // Pinned Claude Agent prose: `Resets at <ISO>.` A wall-clock time without an offset is not guessed.
  for (const match of text.matchAll(/\bresets?\s+at\s+(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d))/gi)) {
    const at = Date.parse(match[1])
    if (Number.isFinite(at) && at > 0 && (!Number.isFinite(occurredAt) || at > occurredAt)) times.push(at)
  }
  return times.length ? Math.max(...times) : null
}

function nestedMessage(body) {
  if (!body || body.length > MAX_TEXT) return ''
  let value
  try { value = JSON.parse(body) } catch { return '' }
  const message = value?.error?.message ?? value?.message
  return typeof message === 'string' ? message : ''
}

// Input is untrusted: bound parsing and retain no provider content.
export function classifyError(error, model, occurredAt) {
  if (!error || typeof error !== 'object') return null
  const message = typeof error.message === 'string' ? error.message : ''
  const body = typeof error.response?.body === 'string' ? error.response.body : ''
  // Provider content is untrusted: look only at bounded head and tail, and keep nothing.
  const bounded = value => value.length <= MAX_TEXT ? value : `${value.slice(0, MAX_TEXT / 2)} ${value.slice(-MAX_TEXT / 2)}`
  const unescape = value => {
    let result = value
    for (let i = 0; i < 3; i++) result = result.replace(/\\+(["'\\])/g, '$1')
    return result
  }
  const text = unescape(bounded(`${bounded(message)} ${bounded(body)}`))
  const status = Number.isFinite(Number(error.status)) ? Number(error.status) : undefined
  // A structural hard error is settled before any prose is read: an auth, payment, policy or unsupported
  // payload failure must not schedule just because its text quotes a fallback limit code.
  if (error.type === 'provider.auth' || HARD_TYPES.has(error.type)) return null
  if (status !== undefined && HARD_STATUS.has(status)) return null
  // The fallback section must come from the provider message, not from the same message duplicated
  // inside the HTTP body envelope. Otherwise primary `insufficient_quota` text after the nested
  // fallback would veto a real resettable Codex window. If the message is empty (reviewer plugin
  // evidence), use the message nested in the body instead of the whole envelope.
  const candidates = []
  if (message) candidates.push(message)
  const nested = nestedMessage(body)
  if (nested && nested !== message) candidates.push(nested)
  if (!candidates.length && body) candidates.push(body)
  for (const candidate of candidates) {
    const source = unescape(bounded(candidate))
    const fallback = /fallback\s+to\s+[^\n]{0,512}?cliproxy\//i.exec(source)
    if (!fallback) continue
    const afterRoute = fallback.index + fallback[0].length
    const nextRoute = /fallback\s+to\s+/i.exec(source.slice(afterRoute))
    const section = source.slice(fallback.index, nextRoute ? afterRoute + nextRoute.index : undefined)
    if (/usage_limit_reached|model_cooldown/i.test(section) && !HARD.test(section)) {
      return { notBefore: reset(section, null, occurredAt), source: 'codex' }
    }
  }
  if (HARD.test(text)) return null
  const typed = TYPES.has(error.type)
  const confirmed = CONFIRMED.test(text) || error.type === 'GoUsageLimitError'
  // A generic rate-limit type is the native bucket for any otherwise-unmatched 429, and a transient 429 with
  // only a Retry-After hint is normal throttling. Neither is proof of a resettable window: the provider must
  // name a limit, or the error must be an explicit resettable window type.
  if (!WINDOW_TYPES.has(error.type) && !confirmed) return null
  // Payment status with only generic prose is an intervention case; a real window type stays resettable.
  if (status === 402 && !WINDOW_TYPES.has(error.type) && !(typed && confirmed)) return null
  const provider = typeof model?.providerID === 'string' ? model.providerID : ''
  const id = typeof model?.modelID === 'string' ? model.modelID : typeof model?.id === 'string' ? model.id : ''
  // Only structural error codes qualify as Go evidence, not incidental mentions in diagnostic prose.
  let parsed
  try { parsed = JSON.parse(body) } catch {}
  const goCode = [error.type, error.code, parsed?.type, parsed?.code, parsed?.error?.type, parsed?.error?.code].includes('GoUsageLimitError')
  const source = error.type === 'provider.go-limit' || goCode || provider === 'opencode-go' || /(?:^|\/)opencode-go\//i.test(id) ? 'go' : (provider === 'cliproxy' || /^cliproxy\//i.test(id)) ? 'codex' : undefined
  return { notBefore: reset(text, error, occurredAt), ...(source ? { source } : {}) }
}

// The model must come from the assistant whose error is the same failure. The newest assistant may be an
// unrelated later step, and an older one may use a different route.
function failedModel(messages, error, created) {
  if (!Array.isArray(messages)) return undefined
  const target = typeof error?.message === 'string' ? error.message : ''
  for (const message of messages) {
    if (message?.type !== 'assistant' || !message.error || !message.model) continue
    const sameMessage = target !== '' && typeof message.error.message === 'string' && message.error.message === target
    const sameType = typeof error?.type === 'string' && message.error.type === error.type
    if (!sameMessage && !(sameType && target === '')) continue
    const completed = message.time?.completed ?? message.time?.created
    if (Number.isFinite(created) && Number.isFinite(completed) && Math.abs(completed - created) > CORRELATION_WINDOW) continue
    return message.model
  }
  return undefined
}

export async function classify(event, context = {}) {
  const messages = context.messages?.data
  const model = failedModel(messages, event?.data?.error, event?.created)
  return classifyError(event?.data?.error, model, event?.created)
}
