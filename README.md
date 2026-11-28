# OpenCode goal autoresume

A local macOS user process plus an OpenCode server plugin. Together they resume the native `/goal` in OpenCode V2 **2.4.2** after a provider quota pause, using the built-in `goal resume` command. The same session, goal ID, objective, model and LiteLLM route are kept.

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

The worker never starts, stops, reconfigures or upgrades OpenCode. It reads the private service registration, verifies `/api/info` PID/version, and talks only to that local service.

## Requirements

- macOS with launchd.
- Node.js 20 or newer (`node --version`).
- OpenCode V2 **2.4.2** running the shared local service. The worker rejects other versions and stale registrations.
- The service registration at `$XDG_STATE_HOME/opencode/service.json` (normally `~/.local/state/opencode/service.json`), owner-only mode.

## 1. Check out and test

```sh
git clone <this-repository> ~/projects/opencode-goal-autoresume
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
ln -sfn "$PWD/src/reviewer.mjs" ~/.config/opencode/plugins/opencode-goal-autoresume.js
opencode reload
```

The `.js` symlink is deliberate: OpenCode 2.4.2 auto-discovers plugin files in `~/.config/opencode/plugins`, while the implementation remains an ESM `.mjs` module. Confirm the plugin RPC is registered before relying on reviewer-quota recovery:

```sh
opencode api POST /api/rpc/opencode-goal-autoresume/get \
  --param "location[directory]=$PWD" \
  -d '{"input":{"sessionID":"ses_probe"}}'
```

An output of `null` is the expected response when no reviewer failure is stored. A 404 means the plugin is not loaded.

If the plugin is absent, the worker still handles quota failures from the main session; it cannot see a quota failure that happened only in the reviewer request.

## 3. Optional quota status (`/limits` sources)

The worker can reuse the read-only collectors from a sibling `opencode-usage` checkout, the same source used for `/limits`:

- default path: `~/projects/opencode-usage`
- override: `--usage /absolute/path/to/opencode-usage`

The checkout must expose `config.js` with `loadConfig()` and `collectors.js` with `createCollectors(config)`. Configure those collectors according to that repository's own documentation. This project only calls them; it does not copy credentials into its state or logs.

When a CLIProxyAPI/Codex or OpenCode Go source is configured, the worker requires a fresh positive status before resuming that route:

- Codex: a routable, live account with quota remaining in every window.
- Go: no blocking rolling, weekly or monthly window in a fresh response.

Missing, stale, unreadable or unknown status is not proof of a reset. With a reliable provider reset time, the worker waits for that time. Without either status or reset time, it uses the bounded retry schedule (15 min, 30 min, 1 h, 2 h, then 4 h, for at most seven days). A known reset farther than seven days is still honored.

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
- `--interval <ms>` — check interval (default 30000). Do not lower this for production.
- `--quota-timeout <ms>` — bound for one collector read (default 2000).

Stop with Ctrl-C or SIGTERM. The queue is durable; a stopped worker resumes the same queue on the next start.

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
- `recovery.waiting-schedule`, `recovery.waiting-quota`, `recovery.waiting-readiness` — why a goal is not sent yet.
- `recovery.resume-intent`, `recovery.resume-accepted`, `recovery.resume-ambiguous` — command lifecycle.
- `recovery.cancelled` — `archived`, `moved`, `cleared`, `replaced`, `pause-changed` or `finished`.
- `worker.open-code-unavailable`, `worker.reconnected` — service availability.

The durable queue is `queue.json` in the state directory and contains only session ID, goal ID, pause timestamp, directory, reset/schedule fields, attempt state and an optional quota source. It never contains objectives, prompts or provider responses.

There are no system or external notifications.

## Behaviour and limits

- Resume is the native `goal resume` in the original session. The background process does not choose an agent, model, variant or fallback provider.
- Main-session quota failures are correlated with the exact goal pause reason and timestamp. Reviewer-only failures require the plugin's signal bound to the same goal ID and paused revision.
- A payment, authentication, context, policy or generic 429 failure is not scheduled as a quota wait.
- Manual user pauses, `/goal clear`, archived sessions, replacement goals and already-running sessions cancel pending work. OpenCode 2.4.2 has no compare-and-set resume command, so a small race remains between the final read and the command; per-session serialization and fresh reads reduce it but cannot remove it.
- A confirmed ambiguous command is not retried immediately. The next scheduled check must find the same paused revision and an idle session.
- All ready goals are dispatched concurrently in one check. One slow goal does not hold the others.
