# OpenCode goal autoresume

A local macOS user process plus an OpenCode server plugin. Together they resume the native `/goal` in OpenCode V2 after a provider quota pause, using the built-in `goal resume` command. The same session, goal ID, objective, model and LiteLLM route are kept.

This repository intentionally contains **no automatic installer and no notification code**. Installation, plugin linking, usage-source configuration and launchd activation are manual actions.

## Components

- `src/worker.mjs` — long-lived process. Discovers the shared local OpenCode service, follows native events, reconciles historical pauses, persists the queue and sends `goal resume`.
- `src/recovery.mjs` — quota classification, reset/backoff scheduling, per-session serialization, ambiguity handling and cancellation.
- `src/quota.mjs` — sanitized provider-error classification. No raw messages, headers or prompts are stored.
- `src/quota-source.mjs` — optional read-only CLIProxyAPI/Codex and OpenCode Go status through the sibling `opencode-usage` collectors.
- `src/reviewer.mjs` — OpenCode server plugin and worker-side evidence reader for quota failures during the goal reviewer request.
- `src/opencode.mjs` — authenticated V2 HTTP/SSE client for the shared service.
- `src/store.mjs` — private durable queue under the state directory.
- `src/launchagent.mjs` + `scripts/generate-launchagent.mjs` — user LaunchAgent renderer. Rendering never installs or starts anything.

The worker never starts, stops, reconfigures or upgrades OpenCode. It reads the private service registration, verifies the server PID via `/api/info`, and talks only to that local service.

## Requirements

- macOS with launchd.
- Node.js 20 or newer (`node --version`).
- OpenCode V2 running the shared local service with the native `/goal` API. Tested with **2.4.2** and **2.4.3**; the worker does not check the version number.
- The service registration at `$XDG_STATE_HOME/opencode/service.json` (normally `~/.local/state/opencode/service.json`), owner-only mode.

## 1. Check out and test

Work in your existing checkout (this repository has no configured remote):

```sh
cd ~/projects/opencode-goal-autoresume
node --test
```

The complete isolated acceptance run is opt-in because it launches a temporary OpenCode server:

```sh
OPENCODE_TEST_EXECUTABLE="$(command -v opencode)" node --test test/isolated.test.mjs
```

It uses a temporary HOME/config/data/state/cache tree, a fake local OpenAI-compatible HTTP/SSE provider, fake read-only quota endpoints and a private fixture registration derived from `/api/info`. It never reads or changes the live OpenCode configuration or live sessions.

## 2. Link the reviewer plugin

The plugin records only a normalized quota signal for the native reviewer request. It does not schedule or resume anything.

```sh
mkdir -p ~/.config/opencode/plugins
ln -s "$PWD/src/reviewer.mjs" ~/.config/opencode/plugins/opencode-goal-autoresume.js
opencode reload
```

The `.js` symlink is deliberate: OpenCode 2.4.2 auto-discovers plugin files in `~/.config/opencode/plugins`, while the implementation remains an ESM `.mjs` module. `ln -s` without `-f` will not clobber an existing unrelated file at that path; remove a stale symlink yourself first. Confirm the plugin RPC is registered before relying on reviewer-quota recovery:

```sh
opencode api rpc.call \
  --param rpcID=opencode.goal-autoresume \
  --param method=get \
  --param "location[directory]=$PWD" \
  -d '{"input":{"sessionID":"ses_probe"}}'
```

Use the registered operation `rpc.call` (POST `/api/rpc/:rpcID/:method`). A raw `POST /api/rpc/...` with `--param` is *not* interpolated: the pinned CLI ignores `--param` for raw method/path requests. An output of `null` is the expected response when no reviewer failure is stored. An absent plugin is reported as an `rpc.unavailable` protocol error, which the pinned server maps to **HTTP 400**, not 404.

If the plugin is absent, the worker still handles quota failures from the main session; it cannot see a quota failure that happened only in the reviewer request. Reviewer evidence is collected only from OpenCode's buffered HTTP/SSE provider responses: native HTTP providers and `openai-compatible` routes. The built-in Claude Agent provider streams through the Claude SDK and does not pass through that HTTP hook, so a reviewer-only limit there may surface as the generic goal pause without proof; the goal then stays paused until it is resumed manually.

## 3. Optional quota status (`/limits` sources)

The worker can reuse the read-only collectors from a sibling `opencode-usage` checkout, the same source used for `/limits`:

- default path: `~/projects/opencode-usage`
- override: `--usage /absolute/path/to/opencode-usage`

The checkout must expose `config.js` with `loadConfig()` and `collectors.js` with `createCollectors(config)`. Configure those collectors according to that repository's own documentation. This project only calls them; it does not copy credentials into its state or logs.

When a CLIProxyAPI/Codex or OpenCode Go source is configured, the worker requires a fresh positive status before resuming that route:

- Codex: a routable, live account with quota remaining in every window.
- Go: no blocking rolling, weekly or monthly window in a fresh response.

A fresh blocked status always wins, even over a reset time in the past. A missing, stale or unreadable status is never proof of a reset; when the failure itself carried a reliable reset time, the worker waits for that time instead. Without either status or reset time, it uses the bounded retry schedule (15 min, 30 min, 1 h, 2 h, then 4 h, for at most seven days). A known reset farther than seven days is still honored. Concurrent candidates share one in-flight read per source, and the observation is not cached beyond that pass. A Codex account counts only when its own status is a healthy label and its live quota windows all have room.

If no usage checkout is available, the worker simply has no provider-status source; main-session quota errors with a reset time still work.

## 4. Manual run

```sh
node src/worker.mjs \
  --usage "$HOME/projects/opencode-usage" \
  --state "$HOME/.local/state/opencode-goal-autoresume" \
  --interval 30000
```

Useful flags:

- `--usage <absolute-path>` — optional `opencode-usage` checkout.
- `--state <absolute-path>` — queue directory (default `$XDG_STATE_HOME/opencode-goal-autoresume`).
- `--interval <ms>` — dispatch check interval (default 30000). Do not lower this for production.
- `--catch-up-interval <ms>` — full historical catch-up interval (default 300000). The light dispatch pass, live event stream and startup never wait behind it.
- `--quota-timeout <ms>` — bound for one collector read (default 2000).

Stop with Ctrl-C or SIGTERM. The queue is durable; a stopped worker resumes the same queue on the next start, and a shutdown waits for an in-flight durable write.

Only one worker may own the queue. The worker takes a kernel lease at `$XDG_STATE_HOME/opencode-goal-autoresume/worker.lock` with `/usr/bin/lockf -k -t 0`; the lock is released when the process exits, so there is no stale lock to clean up. The path is independent of `--state`, so a second manual run or a launchd start while another worker is alive logs `worker.already-running` and exits cleanly instead of resuming the same goal twice. If the lease holder itself dies unexpectedly, the worker logs `worker.lease-lost`, stops discovery and dispatch, and exits with a non-zero code rather than continuing unprotected.

## 5. Install the LaunchAgent manually

Render a plist with explicit absolute paths. Nothing is written outside `--out` and no service is loaded.

```sh
mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs/opencode-goal-autoresume"
node scripts/generate-launchagent.mjs \
  --repo "$PWD" \
  --node "$(command -v node)" \
  --usage "$HOME/projects/opencode-usage" \
  --state "$HOME/.local/state/opencode-goal-autoresume" \
  --logs "$HOME/Library/Logs/opencode-goal-autoresume" \
  --out "$HOME/Library/LaunchAgents/com.opencode.goal-autoresume.plist"

plutil -lint "$HOME/Library/LaunchAgents/com.opencode.goal-autoresume.plist"
```

launchd does not inherit your shell environment. The worker still finds the OpenCode service and the usage checkout under the default roots (`~/.local/state`, `~/.config`). If either lives elsewhere, pass `--state-home` and/or `--config-home` so the plist sets `XDG_STATE_HOME` / `XDG_CONFIG_HOME`; `--state-home` also keeps discovery and the single-owner lease on the same root. The plist contains no credentials: the usage collectors read their own configured secret files, so copy those files to the account launchd runs as rather than putting secrets in the plist.

Activate it only after reviewing the generated plist:

```sh
launchctl bootstrap gui/"$(id -u)" "$HOME/Library/LaunchAgents/com.opencode.goal-autoresume.plist"
launchctl print gui/"$(id -u)"/com.opencode.goal-autoresume
```

`RunAtLoad` starts the worker at login. `KeepAlive.SuccessfulExit=false` restarts it after a crash but not after a clean stop. Launchd does not need the OpenCode UI; the queue survives sleep, logout and restart. If the service is temporarily unavailable, the worker retries discovery and does not send commands to an unknown service.

## 6. Uninstall / disable

```sh
launchctl bootout gui/"$(id -u)"/com.opencode.goal-autoresume
rm -f "$HOME/Library/LaunchAgents/com.opencode.goal-autoresume.plist"
rm -f "$HOME/.config/opencode/plugins/opencode-goal-autoresume.js"
opencode reload
```

Optional state and log removal:

```sh
rm -rf "$HOME/.local/state/opencode-goal-autoresume"
rm -rf "$HOME/Library/Logs/opencode-goal-autoresume"
```

Removing the plugin stops reviewer-quota evidence. Removing the queue drops pending waits; paused native goals themselves are untouched.

## Diagnostics

The worker writes one JSON object per line to stdout, which launchd redirects to `worker.log`; errors go to `worker.err.log`. Only closed event names and operational identifiers/timestamps are emitted. It does not log objectives, prompts, provider bodies, headers, tokens or credentials.

Useful lines:

- `recovery.queued` — `sessionID`, `goalID`, `pauseAt`, quota `source`, `notBefore`, `nextAt`.
- `recovery.waiting-schedule`, `recovery.waiting-quota`, `recovery.waiting-reset`, `recovery.waiting-readiness`, `recovery.waiting-hold` — why a goal is not sent yet.
- `recovery.resume-intent`, `recovery.resume-accepted`, `recovery.resume-ambiguous` — command lifecycle.
- `recovery.intent-not-durable`, `recovery.durability-failed` — a disk write failed; no command is sent without a durable intent.
- `recovery.expired` — the seven-day unknown-reset horizon was reached.
- `recovery.cancelled` — `archived`, `deleted`, `progress`, `moved`, `cleared`, `replaced`, `pause-changed` or `finished`.
- `worker.already-running` — another worker owns the lease.
- `worker.lease-lost` — the lease holder died unexpectedly; the worker stops instead of dispatching unprotected.
- `worker.open-code-unavailable`, `worker.reconnected` — service availability.

The durable queue is `queue.json` in the state directory and contains only session ID, goal ID, pause timestamp, directory, reset/schedule fields, attempt state and an optional quota source. It never contains objectives, prompts or provider responses. In-memory correlation evidence for live events is bounded by count and age; nothing raw is written to disk.

There are no system or external notifications.

## Behaviour and limits

- Resume is the native `goal resume` in the original session. The background process does not choose an agent, model, variant or fallback provider; the isolated scenario starts the goal on a non-default fixture variant and asserts the final session keeps that exact provider, model and variant.
- Main-session quota failures are correlated with the exact goal pause reason and timestamp. Reviewer-only failures require the plugin's signal bound to the same goal ID and paused revision.
- A payment, authentication, context, policy or generic 429 failure is not scheduled as a quota wait.
- Manual user pauses, `/goal clear`, archived sessions, replacement goals and already-running sessions cancel pending work. OpenCode 2.4.2 has no compare-and-set resume command, so a small race remains between the final read and the command; per-session serialization and fresh reads reduce it but cannot remove it.
- A confirmed ambiguous command is not retried immediately. The next scheduled check must find the same paused revision and an idle session.
- All ready goals are dispatched concurrently in one check. One slow goal does not hold the others.
- A staged session revert is treated as a user hold; the worker does not resume into it.
- The durable write before a command is verified again immediately before the native POST, so an archive, manual pause, `/goal clear`, replacement, staged revert or a busy session that lands during that write wins. OpenCode 2.4.2 still has no compare-and-set resume, so a race after that last read remains and is documented rather than claimed solved.
- A command timeout is never treated as a duplicate immediately: the next check re-reads the native goal and only repeats for the same paused revision and an idle session. If the server accepted the command, later observation sees `active`, then `complete`, and no second command is sent.
- The queue keeps an unknown-reset series across immediate repeated refusals and restarts, ages it from the real first pause, and stops (with a tombstone) after seven days.
