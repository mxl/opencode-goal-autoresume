const MAX_TEXT = 65536
const HARD = /insufficient[_ -]quota|billing|payment|balance|unauthori[sz]ed|invalid.api.key|context.{0,20}(length|window|overflow)/i
// Plain "429" or prose "rate limit" is not enough; a named limit code is.
const CONFIRMED = /usage[_ -]?limit[_ -]?(?:reached|exceeded)|rate[_ -]?limit[_ -]?(?:reached|exceeded)|limit_reached|GoUsageLimitError|BudgetLimitError|FreeUsageLimitError|model_cooldown/i
const TYPES = new Set(['provider.rate-limit', 'provider.go-limit', 'provider.free-limit', 'provider.budget-limit', 'provider.chatgpt-limit'])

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
  if (error.type === 'provider.auth' || HARD.test(text)) return null
  // A plain "429" or prose "rate limit" is not enough on its own. A status code qualifies only
  // alongside rate-limit wording and a bounded, trustworthy reset from the provider.
  const structured = Number(error.status) === 429 && /rate|throttl|limit/i.test(text) &&
    Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0
  if (!TYPES.has(error.type) && !CONFIRMED.test(text) && !structured) return null
  const provider = typeof model?.providerID === 'string' ? model.providerID : ''
  const id = typeof model?.modelID === 'string' ? model.modelID : typeof model?.id === 'string' ? model.id : ''
  const source = error.type === 'provider.go-limit' || provider === 'opencode-go' ? 'go' : (provider === 'cliproxy' || /^cliproxy\//i.test(id)) ? 'codex' : undefined
  return { notBefore: reset(text, error, occurredAt), ...(source ? { source } : {}) }
}

export async function classify(event, context = {}) {
  const messages = context.messages?.data
  const assistant = Array.isArray(messages) ? messages.find(message => message?.type === 'assistant' && message.model) : undefined
  return classifyError(event?.data?.error, assistant?.model, event?.created)
}
