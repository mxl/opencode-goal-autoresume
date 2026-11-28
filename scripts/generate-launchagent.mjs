#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { createLaunchAgent, LABEL } from '../src/launchagent.mjs'

const usage = `Usage: node scripts/generate-launchagent.mjs --repo <checkout> [options]

Options:
  --repo <path>          Absolute checkout path (required)
  --node <path>          Node executable (default: current node)
  --usage <path>         Absolute opencode-usage checkout (optional)
  --state <path>         Absolute state directory
  --logs <path>          Absolute log directory
  --interval <ms>        Recovery check interval (default: 30000)
  --catch-up-interval <ms>  Historical catch-up interval (default: 300000)
  --quota-timeout <ms>   Collector timeout (default: 2000)
  --state-home <path>    XDG_STATE_HOME for the OpenCode service registration and lease
  --config-home <path>   XDG_CONFIG_HOME (set when it differs from the launchd default)
  --label <name>         LaunchAgent label (default: ${LABEL})
  --out <file>           Write the plist to a file instead of stdout
`

const options = {}
const argv = process.argv.slice(2)
for (let index = 0; index < argv.length; index++) {
  const flag = argv[index], value = argv[index + 1]
  if (flag === '--help' || flag === '-h') { process.stdout.write(usage); process.exit(0) }
  if (flag === '--repo') options.repo = value
  else if (flag === '--node') options.node = value
  else if (flag === '--usage') options.usagePath = value
  else if (flag === '--state') options.stateDirectory = value
  else if (flag === '--logs') options.logDirectory = value
  else if (flag === '--interval') options.interval = Number(value)
  else if (flag === '--quota-timeout') options.quotaTimeoutMs = Number(value)
  else if (flag === '--catch-up-interval') options.catchUpInterval = Number(value)
  else if (flag === '--state-home') options.stateHome = value
  else if (flag === '--config-home') options.configHome = value
  else if (flag === '--label') options.label = value
  else if (flag === '--out') options.out = value
  else { console.error(`Unknown option: ${flag}`); process.exit(2) }
  if (value === undefined) { console.error(`Missing value for ${flag}`); process.exit(2) }
  index++
}

if (!options.repo || !isAbsolute(options.repo)) {
  console.error('--repo must be an absolute checkout path')
  process.exit(2)
}
if (options.interval !== undefined && !(Number.isFinite(options.interval) && options.interval > 0)) {
  console.error('Invalid --interval')
  process.exit(2)
}
if (options.quotaTimeoutMs !== undefined && !(Number.isFinite(options.quotaTimeoutMs) && options.quotaTimeoutMs > 0)) {
  console.error('Invalid --quota-timeout')
  process.exit(2)
}
if (options.catchUpInterval !== undefined && !(Number.isFinite(options.catchUpInterval) && options.catchUpInterval > 0)) {
  console.error('Invalid --catch-up-interval')
  process.exit(2)
}

const out = options.out
delete options.out
let plist
try {
  plist = createLaunchAgent(options)
} catch (error) {
  console.error(error.message)
  process.exit(2)
}
if (out) {
  if (!isAbsolute(out)) { console.error('--out must be an absolute path'); process.exit(2) }
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, plist, { mode: 0o644 })
} else {
  process.stdout.write(plist)
}
