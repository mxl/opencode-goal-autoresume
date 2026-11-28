import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

export const LABEL = 'com.opencode.goal-autoresume'

const escape = value => String(value)
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;')
  .replaceAll("'", '&apos;')

const absolute = (name, value) => {
  if (typeof value !== 'string' || !isAbsolute(value)) throw new Error(`${name} must be an absolute path`)
  return value
}

/**
 * Generate a user LaunchAgent for the local worker. Paths are explicit parameters so a checkout
 * under another home or a fixture usage directory can be used without editing a repository file.
 * This only renders a plist; installation stays a manual user action.
 */
export function createLaunchAgent({
  label = LABEL,
  node = process.execPath,
  repo,
  worker = 'src/worker.mjs',
  usagePath,
  stateDirectory = join(homedir(), '.local', 'state', 'opencode-goal-autoresume'),
  logDirectory = join(homedir(), 'Library', 'Logs', 'opencode-goal-autoresume'),
  interval = 30_000,
  quotaTimeoutMs = 2_000,
  catchUpInterval,
  // launchd does not inherit a shell's XDG roots. When the OpenCode service or the usage checkout lives
  // outside the defaults, pass the roots explicitly so discovery and the single-owner lease agree.
  stateHome,
  configHome,
} = {}) {
  if (typeof label !== 'string' || !label) throw new Error('label is required')
  const args = [
    absolute('node', node),
    join(absolute('repo', repo), worker),
    '--state', absolute('stateDirectory', stateDirectory),
    '--interval', String(interval),
    '--quota-timeout', String(quotaTimeoutMs),
  ]
  if (usagePath !== undefined) args.push('--usage', absolute('usagePath', usagePath))
  if (catchUpInterval !== undefined) args.push('--catch-up-interval', String(catchUpInterval))
  const environment = [
    ...(stateHome === undefined ? [] : [['XDG_STATE_HOME', absolute('stateHome', stateHome)]]),
    ...(configHome === undefined ? [] : [['XDG_CONFIG_HOME', absolute('configHome', configHome)]]),
  ]
  const log = absolute('logDirectory', logDirectory)
  const program = args.map(value => `    <string>${escape(value)}</string>`).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escape(label)}</string>
  <key>ProgramArguments</key>
  <array>
${program}
  </array>
  <key>WorkingDirectory</key>
  <string>${escape(absolute('repo', repo))}</string>${environment.length ? `
  <key>EnvironmentVariables</key>
  <dict>
${environment.map(([key, value]) => `    <key>${key}</key>\n    <string>${escape(value)}</string>`).join('\n')}
  </dict>` : ''}
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ProcessType</key>
  <string>Background</string>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>StandardOutPath</key>
  <string>${escape(join(log, 'worker.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${escape(join(log, 'worker.err.log'))}</string>
</dict>
</plist>
`
}
