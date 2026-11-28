# 04: Восстановить ожидание после перезапуска и при неизвестном сбросе

**What to build:** Процесс сохраняет очередь и сроки, подхватывает подтверждённые исторические паузы, переживает сон и перезапуск и согласует результат неоднозначной команды с OpenCode.

**Blocked by:** 01

**Status:** resolved

- [x] Очередь и сроки на диске; восстановление после сна, разрыва связи или перезапуска не проигрывает пропущенные попытки пачкой.
- [x] Для подтверждённого ограничения без сведений о сбросе: 15 минут, 30 минут, 1 час, 2 часа, затем каждые 4 часа, до 7 дней. Известное время сброса может выходить за этот срок.
- [x] Историческая пауза с доказательством квоты обрабатывается по тому же правилу; пауза без доказательства не восстанавливается.
- [x] После неоднозначного `resume` нет немедленного повтора; следующая проверка может повторить только ту же подтверждённую паузу в простаивающей сессии. При неизвестном состоянии ожидание продолжается.
- [x] Автоматизированно проверить жизненный цикл, контроль времени, восстановление и неоднозначные исходы.

## Comments

- После слияния `e28ea76` в `integrate/goal-autoresume` (коммит `d50562d`) команда `node --test` прошла: 21 тест, без ошибок и пропусков.
- На финальном ревью предстоит проверить очистку записей о завершённых сериях попыток: серии с неизвестным временем сброса перестают отправлять команды через семь дней, но их записи могут оставаться в очереди.

- Final review re-verification (`6632bf4`): the open question about completed unknown-reset series is closed. Reaching seven days now stops the attempts and stores an `expired` tombstone, so a restart or a later reconciliation cannot re-age the same pause and grant a fresh seven days. A historical pause is aged from its real `goal.updatedAt`, so a pause first indexed days later does not get a new window. A live archive or deletion, and a real `session.step.ended`, cancel the record; a series survives immediate repeated refusals until real progress.
- Historical evidence uses assistant-only message pages with the opaque cursor, bounded by the pause timestamp, so later manual chat does not hide an old failure and a read failure stays distinct from "no evidence". A cached failure from a different pause no longer suppresses the historical scan, and the in-memory failure cache is bounded by count and age.
- The worker runs a light dispatch pass every `--interval` and the full catch-up every `--catch-up-interval`, independent of each other and of the SSE stream; shutdown waits for in-flight writes.
- `OPENCODE_TEST_EXECUTABLE=$(command -v opencode) node --test`: 99 tests, 0 failures, 0 skipped. Documented remaining limitation: OpenCode 2.4.2 has no compare-and-set resume.

- Follow-up review: the startup historical crawl is kicked off without being awaited, so the first dispatch pass and the live SSE stream never wait behind it, and a failing or blocked crawl cannot stall either; in-flight startup/interval tasks are drained before the process lease is released. A cancellation or abort that lands during the second guard's HTTP reads now re-checks entry identity and the abort signal immediately before the native POST, so a removed or replaced record is never dispatched.
