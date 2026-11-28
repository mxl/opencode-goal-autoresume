import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classify, classifyError } from '../src/quota.mjs'

test('classifies a structured temporary limit without leaking its message', async () => {
  assert.deepEqual(await classify({ created: 1000, data: { error: { type: 'provider.rate-limit', message: 'Usage limit reached: secret', retryAfterMs: 500 } } }), { notBefore: 1500 })
  assert.deepEqual(classifyError({ type: 'provider.go-limit', message: 'secret' }, {}, 1000), { notBefore: null, source: 'go' })
  for (const error of [{ status: 429, message: '429' }, { type: 'provider.quota', message: 'insufficient_quota' }, { type: 'provider.auth', message: 'rate limit' }]) assert.equal(classifyError(error, {}, 1000), null)
})

test('mixed escaped fallback quota wins over primary billing, with a scoped reset', () => {
  const nested = JSON.stringify({ error: { type: 'usage_limit_reached', resets_at: 1800000000 } })
  const message = `insufficient_quota. Fallback to litellm.cliproxy/atlas failed: ${JSON.stringify(nested)}`
  assert.deepEqual(classifyError({ type: 'provider.quota', message }, { providerID: 'litellm' }, 1700000000000), { notBefore: 1800000000000, source: 'codex' })
  assert.equal(classifyError({ message: 'insufficient_quota; usage_limit_reached' }, {}, 1000), null)
})

test('the outer body envelope repeating a primary failure does not veto the fallback window', () => {
  const message = 'insufficient_quota. Fallback to cliproxy/fixture-codex: {"type":"usage_limit_reached","resets_in_seconds":1}'
  const body = JSON.stringify({ error: { message, type: 'insufficient_quota', code: 'insufficient_quota' } })
  assert.deepEqual(classifyError({ type: 'provider.quota', message, response: { body } }, {}, 1000), { notBefore: 2000, source: 'codex' })
  // A body-only envelope uses its nested message, not its `code` field, for the hard check.
  assert.deepEqual(classifyError({ type: 'provider.quota', message: '', response: { body } }, {}, 1000), { notBefore: 2000, source: 'codex' })
})

test('recognizes fallback cooldown and limits without trusting primary retry times', () => {
  assert.deepEqual(classifyError({ type: 'provider.quota', retryAfterMs: 5, message: 'insufficient_quota. Fallback to cliproxy/gpt-x: {"type":"model_cooldown","reset_seconds":60}' }, {}, 1000), { notBefore: 61000, source: 'codex' })
  assert.deepEqual(classifyError({ message: 'Fallback to cliproxy/gpt-x: {"type":"usage_limit_reached","resets_in_seconds":120}' }, {}, 1000), { notBefore: 121000, source: 'codex' })
  assert.deepEqual(classifyError({ message: 'Fallback to cliproxy/gpt-x: {"type":"usage_limit_reached","resets_at":"2027-01-01T00:00:00Z"}' }, {}, 1000), { notBefore: 1798761600000, source: 'codex' })
})

test('hard auth, balance and context failures are never planned', () => {
  for (const error of [
    { type: 'provider.auth', message: 'Unauthorized', retryAfterMs: 1000 },
    { type: 'provider.quota', message: 'insufficient_quota; you exceeded your current quota' },
    { type: 'provider.quota', message: 'billing hard limit reached; rate limit' },
    { type: 'provider.rate-limit', message: 'maximum context length exceeded; 429' },
    { type: 'provider.rate-limit', message: 'invalid api key' },
    { status: 429, message: '429 Too Many Requests' },
    { type: 'provider.rate-limit', message: 'rate limit' , retryAfterMs: null },
    { type: 'provider.content-filter', message: 'usage_limit_reached was mentioned in a policy block' },
  ]) assert.equal(classifyError(error, {}, 1000), null, error.message)
  // A proven temporary limit without a trustworthy clock still waits on the rare schedule.
  assert.deepEqual(classifyError({ type: 'provider.rate-limit', message: 'Rate limit reached' }, {}, 1000), { notBefore: null })
  assert.equal(classifyError({ type: 'provider.rate-limit', message: 'rate limit', retryAfterMs: 0 }, {}, 1000), null)
})

test('structurally temporary errors work even when the message is opaque', () => {
  for (const type of ['provider.free-limit', 'provider.chatgpt-limit', 'provider.budget-limit']) assert.deepEqual(classifyError({ type, message: '' }, {}, 1), { notBefore: null })
  assert.deepEqual(classifyError({ type: 'provider.go-limit', message: '' }, {}, 1), { notBefore: null, source: 'go' })
  assert.deepEqual(classifyError({ type: 'provider.go-limit', message: 'Go weekly usage limit reached', status: 429 }, {}, 1), { notBefore: null, source: 'go' })
})

test('a bare typed 429 is not a quota unless a provider limit or a real retry hint says so', () => {
  // The native classifier types any otherwise-unmatched 429 as provider.rate-limit; that alone is not proof.
  assert.equal(classifyError({ type: 'provider.rate-limit', status: 429, message: 'Request failed' }, {}, 1000), null)
  assert.equal(classifyError({ type: 'provider.rate-limit', status: 429, message: '' }, {}, 1000), null)
  // A retry hint alone is ordinary throttling OpenCode already manages, not a stopped quota window.
  assert.equal(classifyError({ type: 'provider.rate-limit', status: 429, message: '', retryAfterMs: 60_000 }, {}, 1000), null)
  assert.equal(classifyError({ status: 429, message: '429', retryAfterMs: 60_000 }, {}, 1000), null)
  // Real provider wording does identify a temporary limit, and its hint is then honoured.
  assert.deepEqual(classifyError({ type: 'provider.rate-limit', status: 429, message: 'Usage limit reached' }, {}, 1000), { notBefore: null })
  assert.deepEqual(classifyError({ type: 'provider.rate-limit', status: 429, message: 'Usage limit reached', retryAfterMs: 60_000 }, {}, 1000), { notBefore: 61_000 })
})

test('authentication, payment and policy statuses are denied even when their prose echoes a limit code', () => {
  for (const status of [401, 403, 407, 413, 422]) {
    assert.equal(classifyError({ type: 'provider.http', status, message: 'usage_limit_reached' }, {}, 1000), null, `HTTP ${status}`)
    assert.equal(classifyError({ type: 'provider.rate-limit', status, message: 'rate limit reached', retryAfterMs: 60_000 }, {}, 1000), null, `HTTP ${status} with a hint`)
  }
  assert.equal(classifyError({ type: 'provider.http', status: 402, message: 'insufficient_quota usage_limit_reached' }, {}, 1000), null)
  assert.equal(classifyError({ type: 'provider.quota', status: 402, message: 'usage_limit_reached', retryAfterMs: 60_000 }, {}, 1000), null)
  // A recognized resettable budget really is resettable, even on the payment status.
  assert.deepEqual(classifyError({ type: 'provider.budget-limit', status: 402, message: '' }, {}, 1000), { notBefore: null })
  // A confirmed fallback window still rescues a primary payment failure.
  assert.deepEqual(
    classifyError({ type: 'provider.quota', status: 402, message: 'insufficient_quota. Fallback to cliproxy/gpt-x: {"type":"usage_limit_reached","resets_in_seconds":30}' }, {}, 1000),
    { notBefore: 31_000, source: 'codex' },
  )
})

test('a realistic LiteLLM mixed body keeps the confirmed fallback window', () => {
  const message = 'litellm.RateLimitError: OpenAIException - You exceeded your current quota. Fallback to cliproxy/gpt-6.2-astra failed: {\"error\":{\"type\":\"usage_limit_reached\",\"resets_at\":1800000000}}'
  const body = JSON.stringify({ error: { message, type: 'insufficient_quota', code: 'insufficient_quota' } })
  assert.deepEqual(classifyError({ type: 'provider.rate-limit', status: 429, message, response: { body } }, { providerID: 'litellm' }, 1700000000000), { notBefore: 1800000000000, source: 'codex' })
})

test('the pinned Claude Agent reset prose is honoured, and a bare wall-clock time is not guessed', () => {
  const pinned = 'Claude Code subscription limit reached (extra usage). Resets at 2026-01-01T00:00:00.000Z.'
  assert.deepEqual(classifyError({ type: 'provider.rate-limit', status: 429, message: pinned }, {}, Date.parse('2025-12-31T00:00:00Z')), { notBefore: Date.parse('2026-01-01T00:00:00Z') })
  // The live form names a local time without a usable offset; it waits on the unknown-reset ladder instead.
  const live = "You've hit your session limit · resets 4:20pm (America/New_York)"
  assert.deepEqual(classifyError({ type: 'provider.rate-limit', status: 429, message: live }, {}, 1000), { notBefore: null })
})

test('random or hostile payloads stay bounded and produce only classification', () => {
  const huge = 'x'.repeat(2_000_000) + ' Fallback to cliproxy/y {"type":"usage_limit_reached","resets_at":1800000000}'
  const result = classifyError({ message: huge }, {}, 0)
  assert.deepEqual(result, { notBefore: 1800000000000, source: 'codex' })
  for (const value of [null, undefined, 42, 'text', {}, { message: {} }, { response: { body: {} } }, { message: 'Fallback to cliproxy/' + 'a'.repeat(5000) }]) assert.doesNotThrow(() => classifyError(value, {}, 0))
  assert.equal(classifyError('Rate limit reached 429', {}, 0), null)
})

test('Go source requires an exact code or route, not a diagnostic echo', () => {
  assert.deepEqual(classifyError({ type: 'provider.quota', response: { body: '{"error":{"code":"GoUsageLimitError"}}' } }, {}, 1000), { notBefore: null, source: 'go' })
  assert.deepEqual(classifyError({ type: 'GoUsageLimitError', message: '' }, {}, 1000), { notBefore: null, source: 'go' })
  assert.deepEqual(classifyError({ message: 'usage_limit_reached' }, { providerID: 'litellm', id: 'opencode-go/model' }, 1000), { notBefore: null, source: 'go' })
  assert.deepEqual(classifyError({ message: 'usage_limit_reached; diagnostic: GoUsageLimitError' }, {}, 1000), { notBefore: null })
  assert.equal(classifyError({ type: 'provider.auth', status: 401, response: { body: '{"error":{"code":"GoUsageLimitError"}}' } }, {}, 1000), null)
})

test('direct Codex model and Go errors retain their source', async () => {
  const model = { providerID: 'litellm', modelID: 'cliproxy/gpt-x' }
  const messages = { data: [{ type: 'idle' }, { type: 'assistant', model, error: { type: 'provider.rate-limit', message: 'usage limit reached' }, time: { completed: 1000 } }] }
  assert.deepEqual(await classify({ created: 1000, data: { error: { type: 'provider.rate-limit', message: 'usage limit reached' } } }, { messages }), { notBefore: null, source: 'codex' })
  assert.deepEqual(classifyError({ type: 'provider.rate-limit', message: 'usage limit reached' }, { providerID: 'opencode-go', modelID: 'x' }, 1000), { notBefore: null, source: 'go' })
})

test('the model comes from the assistant that actually failed, not the newest unrelated message', async () => {
  const event = { created: 1000, data: { error: { type: 'provider.rate-limit', message: 'usage limit reached' } } }
  const messages = { data: [
    { type: 'idle', outcome: 'failed', error: event.data.error },
    { type: 'assistant', model: { providerID: 'litellm', id: 'cliproxy/gpt-x' }, error: event.data.error, time: { completed: 1000 } },
    { type: 'assistant', model: { providerID: 'litellm', id: 'primary-model' }, time: { completed: 500 } },
  ] }
  assert.deepEqual(await classify(event, { messages }), { notBefore: null, source: 'codex' })
  // An unmatched assistant alone cannot lend its route to a newer failure.
  const mismatched = { data: [{ type: 'assistant', model: { providerID: 'litellm', id: 'cliproxy/gpt-x' }, error: { message: 'a different failure' }, time: { completed: 1000 } }] }
  assert.deepEqual(await classify(event, { messages: mismatched }), { notBefore: null })
})

test('untrustworthy reset values do not become an immediate resume', () => {
  assert.deepEqual(classifyError({ type: 'provider.rate-limit', message: 'usage_limit_reached', response: { body: { resets_at: 0 } } }, {}, 1000), { notBefore: null })
  assert.deepEqual(classifyError({ type: 'provider.rate-limit', message: 'usage_limit_reached', response: { body: { resets_in_seconds: -5 } } }, {}, 1000), { notBefore: null })
  assert.deepEqual(classifyError({ type: 'provider.rate-limit', message: 'usage_limit_reached', response: { body: { resets_at: 'soon' } } }, {}, 1000), { notBefore: null })
  assert.deepEqual(classifyError({ type: 'provider.rate-limit', message: 'usage_limit_reached', response: { body: '{"resets_at":0}' } }, {}, 1000), { notBefore: null })
  assert.deepEqual(classifyError({ type: 'provider.rate-limit', message: 'usage_limit_reached', response: { body: '{"resets_at":1}' } }, {}, 2000), { notBefore: null })
  assert.deepEqual(classifyError({ type: 'provider.rate-limit', message: 'usage_limit_reached', response: { body: '{"resets_at":"1800000000junk"}' } }, {}, 1000), { notBefore: null })
  assert.deepEqual(classifyError({ type: 'provider.rate-limit', message: 'usage_limit_reached', retryAfterMs: true }, {}, 1000), { notBefore: null })
  assert.equal(classifyError({ status: 429, message: 'provider rate limit', retryAfterMs: 0 }, {}, 1000), null)
})

test('a JSON reset survives only as an escaped string body, as real LiteLLM responses carry it', () => {
  const body = JSON.stringify({ type: 'usage_limit_reached', resets_at: 1800000000 })
  assert.deepEqual(classifyError({ type: 'provider.quota', message: 'usage_limit_reached', response: { body } }, {}, 1000), { notBefore: 1800000000000 })
})

test('a structural hard error is rejected before any fallback prose is scanned', () => {
  const message = 'Unauthorized. Fallback to cliproxy/gpt-x: {"type":"usage_limit_reached","resets_in_seconds":30}'
  // The envelope type already says authentication: the quoted fallback cannot rescue it.
  assert.equal(classifyError({ type: 'provider.auth', status: 401, message }, {}, 1000), null)
  // A hard payment status is equally settled by structure.
  assert.equal(classifyError({ type: 'provider.http', status: 402, message }, {}, 1000), null)
  // The same prose on a genuinely resettable provider type keeps the confirmed fallback window.
  assert.deepEqual(classifyError({ type: 'provider.rate-limit', status: 429, message }, {}, 1000), { notBefore: 31_000, source: 'codex' })
})

test('an untyped reviewer frame with a named limit code still schedules, but a hard type never does', () => {
  // The plugin maps a frame without a `type` to provider.unknown; the nested limit code remains the signal.
  assert.deepEqual(classifyError({ type: 'provider.unknown', status: 429, message: 'usage_limit_reached' }, {}, 1000), { notBefore: null })
  assert.equal(classifyError({ type: 'provider.unknown', status: 429, message: 'Request failed' }, {}, 1000), null)
  assert.equal(classifyError({ type: 'provider.transport', message: 'usage_limit_reached', retryAfterMs: 60_000 }, {}, 1000), null)
  assert.equal(classifyError({ type: 'provider.invalid-request', message: 'usage_limit_reached' }, {}, 1000), null)
})
