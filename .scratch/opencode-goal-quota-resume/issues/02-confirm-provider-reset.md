# 02: Подтвердить сброс квоты через CLIProxyAPI и Go

**What to build:** Дождаться доступности нужного маршрута без пробных запросов к модели; распознать сбрасываемую квоту резервного маршрута внутри ошибки LiteLLM.

**Blocked by:** 01

**Status:** resolved

- [x] Смешанная ошибка `insufficient_quota` основного OpenAI и сбрасываемого лимита CLIProxyAPI классифицируется по подтверждённому резерву; чистое исчерпание баланса не планируется.
- [x] Переиспользуются источники `/limits` для свежего статуса CLIProxyAPI Codex и OpenCode Go. Нужен доступный аккаунт Codex с квотой или отсутствие блокирующих окон Go.
- [x] Устаревшие данные, сбой чтения и истёкший таймер сами не считаются подтверждением. Выбранная модель и правила LiteLLM сохраняются.
- [x] Проверить поведение через имитацию источников квоты и ошибок провайдеров.

## Comments

- В `integrate/goal-autoresume` слита ветка `ticket/02-quota` (`6d421e8`). Коммит `3264062` подключает проверку квоты к воркеру: при настроенном источнике по истечении таймера всё равно нужен свежий положительный статус.
- `npm test`: 36 тестов прошли, ошибок и пропусков нет. Имитированные ошибки и источники квоты проверяют смешанный отказ LiteLLM, чистое исчерпание баланса, устаревший статус и сбой чтения Codex, а также блокирующие окна Go. В тесте с имитацией OpenCode V2 отправляется только штатный `goal resume` для той же цели, без параметров модели или маршрута. Прогон на изолированном OpenCode 2.4.2 остаётся в тикете 05.

- Final review fixes (`6632bf4`): a structural hard error (auth, generic 402, policy, transport, invalid request, ChatGPT workspace limit) is now rejected before any fallback prose is scanned, so a quoted `usage_limit_reached` cannot rescue it. A bare typed 429, or a 429 whose only hint is `Retry-After`, is ordinary throttling and no longer schedules; a named provider limit or an explicit resettable window type is required. A realistic LiteLLM mixed envelope still keeps the confirmed fallback window.
- The failing assistant's model is matched by the error itself rather than `messages.data[0]`, so the Codex route is attributed to the request that actually failed. The pinned Claude Agent `Resets at <ISO>.` prose is honoured; a bare wall-clock time is routed to the unknown-reset ladder instead of being guessed.
- With a configured collector, a fresh blocked status overrides a reset date even when it is in the past; an unreadable or stale read falls back to a confirmed reset time, and neither is reported as positive proof. In-flight collector reads are coalesced per source within one ready batch and are not cached across passes. A Codex account needs a healthy status label plus live, in-range quota windows.
- `OPENCODE_TEST_EXECUTABLE=$(command -v opencode) node --test`: 99 tests, 0 failures, 0 skipped. Live configuration unchanged.

- Follow-up review: a Go source is now also selected from a strong structural `GoUsageLimitError` code in the typed error or JSON body, or from an `opencode-go/<model>` route alias, so a wrapped or raw reviewer Go limit still uses the configured read-only Go check. Incidental mentions of that code in diagnostic prose do not qualify, and hard auth/payment errors are still rejected first.
