// A status code alone is not proof that a limit will reset.
export async function classify(event) {
  const error = event?.data?.error
  if (!error || typeof error.message !== 'string') return null
  const text = `${error.message} ${error.response?.body ?? ''}`
  if (/insufficient_quota|billing|payment|balance|unauthori[sz]ed|invalid.api.key|context.{0,20}(length|window|overflow)/i.test(text)) return null
  if (!/rate[ _-]?limit|too many requests|quota.{0,40}(reset|window|exceed)|usage limit/i.test(text)) return null
  const created = event.created
  if (!Number.isFinite(created) || !Number.isFinite(error.retryAfterMs) || error.retryAfterMs < 0) return null
  return { notBefore: created + error.retryAfterMs }
}
