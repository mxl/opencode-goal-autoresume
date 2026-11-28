# 03: Возобновлять цель после квоты на этапе проверки результата

**What to build:** Если отдельный запрос проверки цели упёрся в лимит, фоновое восстановление получает подтверждённый сигнал и возобновляет ту же цель.

**Blocked by:** 01

**Status:** resolved

- [x] Серверный плагин различает запрос проверки встроенной цели и обычные запросы, фиксируя только минимальные сведения о подтверждённой ошибке квоты.
- [x] Сигнал привязан к цели и конкретной паузе; общая причина без сигнала и устаревшая запись не запускают восстановление.
- [x] Проверить на изолированном OpenCode или через контракты его событий и статус цели; интеграционная проверка всей поставки остаётся в 05.

## Comments

- `src/reviewer.mjs` — server plugin `createReviewerPlugin({classify?, clock?, maxBodyBytes?, timeoutMs?})` with default export for OpenCode loading, and the worker reader `createReviewerEvidence({client, directory?})` returning `evidence({session, goal})`.
- Identity: `session.hook('generate')` + first text part of the last user message starting with the pinned reviewer prefix. Non-reviewer generate requests never become evidence.
- Correlation: the active goal revision is captured at request time; the RPC re-reads `opencode.goal.get` and returns a signal only for the same goal ID, the exact paused `updatedAt`, the reviewer pause reason `The goal stopped after an error`, and a pause inside a 30 s window after the observation. Pending (same active revision), stale, replaced, manual, complete or archived pauses return null; irrelevant records are removed.
- Sanitizing: only `{goalID, revision, notBefore, source?, observedAt, epoch}` reach plugin storage. Raw provider bodies, prompts, headers and tokens never persist. HTTP clone is bounded (16 KiB, 2 s) and fail-open; terminal error frames in a 200 SSE stream are parsed while the live stream stays readable and the hook never blocks on collection.
- Pinned error parsing: the Chat Completions `data: {"error":{"message","code"?,"type"?}}` frame is accepted both buffered and as a terminal SSE frame. A numeric `code` becomes the structural HTTP `status`; a string code stays readable in the single bounded raw-JSON copy in `error.response.body`, which is what `classifyError` reads. The reviewer request is always buffered over HTTP, so no WebSocket hook exists.
- Classifier: `src/quota.mjs` merged; the default plugin imports `classifyError` and the integration test drives the real pinned fixture (`insufficient_quota` + nested `usage_limit_reached`/`resets_in_seconds`) to `{notBefore: observedAt + 1000, source: 'codex'}`. An injected classifier keeps unit tests deterministic.
- Merge verification on `integrate/goal-autoresume` at `93a221f`: `npm test` passed all 61 tests. The 19 tests in `test/reviewer.test.mjs` use simulated hooks and goal states to verify reviewer detection, quota evidence, exact pause binding, and rejection of generic or stale evidence. The 6 tests in `test/reviewer-integration.test.mjs` verify the reader/plugin contract, an authenticated local V2-shaped RPC stub, and classification of the pinned fallback SSE fixture.
- Ticket 05 covers worker wiring, plugin placement, and end-to-end verification of native `goal resume` on real isolated OpenCode 2.4.2.

- Final review fixes (`6632bf4`): reviewer responses are sequenced per `generate` attempt and storage mutations are serialized per session, so a delayed old failure body can no longer overwrite, or restore after, a newer success or a newer attempt. `Retry-After` is captured as validated delay-seconds or an HTTP-date and bounded; invalid values are discarded. In-memory attempt bookkeeping is capped.
- Delayed plugin evidence after `goal.changed` is now picked up by a periodic catch-up in the worker, on its own cadence, so it no longer waits for a reconnect.
- Supported reviewer evidence: buffered HTTP/SSE provider responses (native HTTP providers and `openai-compatible`). The built-in Claude Agent provider streams through the Claude SDK instead of that HTTP hook, so a reviewer-only limit there yields only the generic goal pause; the goal stays paused. This is documented in `README.md` and is a confirmed limitation, not a silent gap.
- `OPENCODE_TEST_EXECUTABLE=$(command -v opencode) node --test`: 99 tests, 0 failures, 0 skipped; the isolated scenario runs the real plugin and still recovers a reviewer-request quota failure.
