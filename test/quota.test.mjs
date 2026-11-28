import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classify, classifyError } from '../src/quota.mjs'

test('classifies a structured temporary limit without leaking its message', async () => {
  assert.deepEqual(await classify({ created: 1000, data: { error: { type: 'provider.rate-limit', message: 'secret', retryAfterMs: 500 } } }), { notBefore: 1500 })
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
  ].slice(0, 6)) assert.equal(classifyError(error, {}, 1000), null, error.message)
  // A proven temporary limit without a trustworthy clock still waits on the rare schedule.
  assert.deepEqual(classifyError({ type: 'provider.rate-limit', message: 'Rate limit reached' }, {}, 1000), { notBefore: null })
  assert.equal(classifyError({ type: 'provider.rate-limit', message: 'rate limit', retryAfterMs: -1 }, {}, 1000).notBefore, null)
})

test('structurally temporary errors work even when the message is opaque', () => {
  for (const type of ['provider.rate-limit', 'provider.free-limit', 'provider.chatgpt-limit', 'provider.budget-limit']) assert.deepEqual(classifyError({ type, message: '' }, {}, 1), { notBefore: null })
  assert.deepEqual(classifyError({ type: 'provider.go-limit', message: '' }, {}, 1), { notBefore: null, source: 'go' })
  assert.deepEqual(classifyError({ type: 'provider.go-limit', message: 'Go weekly usage limit reached', status: 429 }, {}, 1), { notBefore: null, source: 'go' })
})

test('random or hostile payloads stay bounded and produce only classification', () => {
  const huge = 'x'.repeat(2_000_000) + ' Fallback to cliproxy/y {"type":"usage_limit_reached","resets_at":1800000000}'
  const result = classifyError({ message: huge }, {}, 0)
  assert.deepEqual(result, { notBefore: 1800000000000, source: 'codex' })
  for (const value of [null, undefined, 42, 'text', {}, { message: {} }, { response: { body: {} } }, { message: 'Fallback to cliproxy/' + 'a'.repeat(5000) }]) assert.doesNotThrow(() => classifyError(value, {}, 0))
  assert.equal(classifyError('Rate limit reached 429', {}, 0), null)
})

test('direct Codex model and Go errors retain their source', async () => {
  const model = { providerID: 'litellm', modelID: 'cliproxy/gpt-x' }
  assert.deepEqual(await classify({ created: 1000, data: { error: { type: 'provider.rate-limit', message: 'rate limited' } } }, { messages: { data: [{ type: 'idle' }, { type: 'assistant', model }] } }), { notBefore: null, source: 'codex' })
  assert.deepEqual(classifyError({ type: 'provider.rate-limit', message: 'limit' }, { providerID: 'opencode-go', modelID: 'x' }, 1000), { notBefore: null, source: 'go' })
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
