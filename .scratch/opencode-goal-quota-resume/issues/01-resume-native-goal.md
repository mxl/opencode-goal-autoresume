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
