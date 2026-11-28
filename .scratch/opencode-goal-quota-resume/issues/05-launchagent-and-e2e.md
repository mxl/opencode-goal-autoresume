# 05: Подготовить запуск под launchd и проверить всю поставку

**What to build:** Поставка работает как пользовательский процесс macOS для общего локального OpenCode, а согласованное поведение подтверждается сквозным испытанием.

**Blocked by:** 02, 03, 04

**Status:** resolved

- [x] Документирован запуск под `launchd`, подключение плагина, необходимые настройки источников `/limits`, диагностика и отключение. Установка управляется пользователем; проверка не меняет рабочий OpenCode.
- [x] Прогон на изолированном OpenCode 2.4.2 с имитацией провайдера и API квот проверяет реальную команду `goal resume`, основной запрос и запрос проверки цели, ожидание и восстановление очереди.
- [x] Сквозная проверка включает несколько целей, сохранение их ID и модели, и отсутствие запуска после архивирования, ручной паузы и `/goal clear`.
- [x] Полный набор тестов проходит; журнал и файлы состояния не содержат ключей, промптов и сырых ответов; уведомлений нет.

## Comments

- Воркер подключает реальный reviewer evidence из `src/reviewer.mjs` и пересоздаёт читатель для текущего клиента после каждого reconnect. Добавлены явные `--usage`, `--state`, `--interval`, `--quota-timeout`, JSON-журнал только с операционными идентификаторами/временами и очистка записей после завершения, архива, очистки или новой паузы. Чтение коллектора квоты ограничено таймаутом; ошибка или зависание источника считается неизвестным статусом.
- Классификатор смешанной ошибки LiteLLM больше не теряет подтверждённый лимит резерва, когда HTTP-конверт повторяет основной `insufficient_quota` после вложенного `usage_limit_reached`.
- Добавлены `src/launchagent.mjs` и `scripts/generate-launchagent.mjs`: plist создаётся только по явным абсолютным путям и не устанавливается автоматически. README описывает ручную установку/удаление LaunchAgent, symlink плагина, необязательный checkout `opencode-usage`, диагностику и отключение.
- Проверка: `OPENCODE_TEST_EXECUTABLE=$(command -v opencode) node --test` — 70 тестов, 0 ошибок. Изолированный тест запускает реальный OpenCode 2.4.2 с временными HOME/XDG, fake OpenAI-compatible HTTP/SSE провайдером, fake read-only quota API, приватной fixture-регистрацией из `/api/info` и реальным плагином. Проверены основная и reviewer-квота, codex-ветка с удержанием статуса, несколько готовых целей с сохранением ID/модели, историческая пауза, ручная пауза, архив и `/goal clear`, а также остановка и повторный запуск воркера с той же очередью.
- Без `OPENCODE_TEST_EXECUTABLE`: 69 тестов проходят, изолированный тест пропускается с указанием причины. `plutil -lint` проверяется в тестах генератора. Рабочий OpenCode, его конфигурация и state не изменялись; временные подпроцессы и каталоги удаляются тестом.
- Проверка после слияния `70bc683` в `integrate/goal-autoresume`: `OPENCODE_TEST_EXECUTABLE=$(command -v opencode) node --test` — 70 тестов, 70 прошли, 0 ошибок, отмен, пропусков и TODO. Изолированный сценарий с OpenCode 2.4.2 прошёл. `git diff --check main...HEAD` завершилась с кодом 0 без вывода.

- Final review fixes (`6632bf4`): a single-owner lease now runs across processes. The worker holds `/usr/bin/lockf -k -t 0` on `$XDG_STATE_HOME/opencode-goal-autoresume/worker.lock`, reports readiness only after the holder's marker, releases by kernel at exit (no stale lock), and exits cleanly as `worker.already-running` for a duplicate manual or launchd start. The lease path is independent of `--state`, so two workers with different queue directories still exclude each other. The isolated scenario starts a duplicate worker and asserts it does not resume in parallel; a CLI regression covers the same path.
- Isolated OpenCode and worker launches now use a scrubbed environment (OS basics plus temporary HOME/XDG roots, fixture password and fixture quota URL) instead of inheriting the real environment.
- README corrections: the RPC probe uses the registered `rpc.call` operation because the pinned CLI ignores `--param` for raw method/path requests; an absent plugin is an `rpc.unavailable` protocol error mapped to HTTP 400, not 404; the plugin link uses non-forcing `ln -s`; the checkout already exists so no clone URL is suggested. The generated plist can set `XDG_STATE_HOME`/`XDG_CONFIG_HOME` because launchd does not inherit a shell, and it carries no credentials.
- `OPENCODE_TEST_EXECUTABLE=$(command -v opencode) node --test`: 99 tests, 99 passed, 0 failed, 0 skipped; `git diff --check` clean. Live OpenCode config, state and LaunchAgent were not touched.

- Follow-up review (`bd4d618` → this commit): the isolated OpenCode 2.4.2 fixture now defines its provider with native V2 `providers` + `package: '@opencode/ai/providers/openai-compatible'` and a non-default `variants: [{id: 'fixture-variant'}]`. Sessions are created with an explicit `{providerID:'fixture', id:'fixture-model', variant:'fixture-variant'}` model, the initial projection is asserted equal to that explicit value (so an undefined field cannot pass by accident), and the final session after the quota reset and native resume is asserted equal to it. `OPENCODE_TEST_EXECUTABLE=$(command -v opencode) node --test`: 108 tests, 108 passed, 0 failed, 0 skipped.
