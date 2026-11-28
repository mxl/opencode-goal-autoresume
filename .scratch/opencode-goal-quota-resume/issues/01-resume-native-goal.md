# 01: Возобновить встроенный `/goal` по времени сброса

**What to build:** Подключить локальный процесс к общему серверу OpenCode V2; после подтверждённой временной ошибки основного запуска и наступления известного сброса продолжить ту же цель штатной командой.

**Blocked by:** None (can start immediately)

**Status:** resolved

- [x] Обрабатывать подтверждённую ошибку квоты основного запуска и состояние конкретной цели. Не трактовать любой `429`, оплату или авторизацию как сбрасываемую квоту.
- [x] Дождаться достоверного времени сброса; вызвать `goal resume` в исходной сессии без смены модели, варианта или агента. Запустить все готовые цели в одном проходе, по одному запросу на сессию.
- [x] Непосредственно перед командой сверить текущую паузу, цель, занятость и архив. Очистка, ручная остановка, заменённая или уже возобновлённая цель исключают отправку.
- [x] Проверить на уровне поведения сквозной путь, включая случаи, когда `resume` отправлять нельзя.
- [x] Предоставить точки для добавления проверки квоты, сигнала проверяющего и сохранения очереди в следующих задачах.

## Comments

- `node --test`: 11 tests passed, including an authenticated local V2-shaped HTTP/SSE fake and injected clock. Real isolated OpenCode integration remains ticket 05.
- Public downstream seams are documented in `README.md`; no service, provider or launchd configuration changed.
- Integration verification: after fast-forwarding `integrate/goal-autoresume` to reviewed commit `8562dc3`, `node --test` passed all 11 tests (0 failures, 0 skipped). The checked criteria cover ticket 01's known-reset path; provider-specific checks, reviewer signals, and queue persistence are follow-up tickets.

- Review re-verification: the pre-command guard now runs both before the durable intent and again immediately after it, so an archive, manual pause, `/goal clear`, replacement, staged revert or busy session that lands during the write blocks the native POST. A dispatch without a durable intent is refused and backed off.
- A timeout whose command the server accepted is observed as `active` and then `complete` on later checks; no second command is sent. Acceptance is logged as accepted even if the post-accept durability write fails.
- `node --test`: 99 tests pass (98 and one skip without `OPENCODE_TEST_EXECUTABLE`); the isolated OpenCode 2.4.2 scenario still resumes the same goal, session and model through the native `goal resume`.
- Remaining native limitation, documented in `README.md`: v2.4.2 has no compare-and-set resume, so a race after the final read still exists; per-session serialization and fresh reads reduce but cannot remove it.
