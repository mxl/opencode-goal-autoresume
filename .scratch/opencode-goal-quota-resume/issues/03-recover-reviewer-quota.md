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
- Tests: `test/reviewer.test.mjs` (17) covers identity, correlation, success/clear, SSE 200 errors, bounded/uncloneable/stalled bodies and reader fail-open; `test/reviewer-integration.test.mjs` (4) exercises the authenticated V2 HTTP RPC and the reader/plugin contract. `node --test`: 32 passed, 0 failed.
- Limitation: the default plugin uses `classifyError` from `src/quota.mjs` when present (ticket 02); without it the default records nothing, so tests inject a classifier and ticket 05 wires the shared one and the plugin placement. Review against the real isolated OpenCode server is ticket 05.
