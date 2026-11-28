import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLaunchAgent, LABEL } from '../src/launchagent.mjs'

test('the generated LaunchAgent has explicit paths and passes plutil -lint', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'goal-launchagent-'))
  try {
    const repo = join(dir, 'repo'), state = join(dir, 'state'), logs = join(dir, 'logs'), usage = join(dir, 'usage')
    const plist = createLaunchAgent({ repo, node: process.execPath, stateDirectory: state, logDirectory: logs, usagePath: usage })
    assert.match(plist, new RegExp(`<string>${LABEL}</string>`))
    assert.match(plist, new RegExp(`<string>${process.execPath}</string>`))
    assert.match(plist, new RegExp(`<string>${join(repo, 'src/worker.mjs')}</string>`))
    assert.match(plist, /<string>--usage<\/string>/)
    assert.doesNotMatch(plist, /OPENCODE_PASSWORD|apiKey|token/i)
    const file = join(dir, 'agent.plist')
    await writeFile(file, plist)
    assert.equal(execFileSync('plutil', ['-lint', file], { encoding: 'utf8' }).trim(), `${file}: OK`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('custom XDG roots are explicit in the plist, since launchd does not inherit a shell', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'goal-launchagent-xdg-'))
  try {
    const plist = createLaunchAgent({
      repo: dir, node: process.execPath, stateDirectory: join(dir, 'state'), logDirectory: join(dir, 'logs'),
      stateHome: join(dir, 'xdg-state'), configHome: join(dir, 'xdg-config'), catchUpInterval: 900_000,
    })
    assert.match(plist, /<key>XDG_STATE_HOME<\/key>\s*<string>[^<]*xdg-state<\/string>/)
    assert.match(plist, /<key>XDG_CONFIG_HOME<\/key>\s*<string>[^<]*xdg-config<\/string>/)
    assert.match(plist, /--catch-up-interval<\/string>\s*<string>900000<\/string>/)
    assert.doesNotMatch(plist, /OPENCODE_PASSWORD|apiKey|token|Bearer/i)
    const file = join(dir, 'agent.plist')
    await writeFile(file, plist)
    assert.equal(execFileSync('plutil', ['-lint', file], { encoding: 'utf8' }).trim(), `${file}: OK`)
    // A relative root is rejected rather than silently inherited from the wrong place.
    assert.throws(() => createLaunchAgent({ repo: dir, stateHome: 'relative/state' }), /stateHome must be an absolute path/)
    // No XDG overrides means defaults, and no empty environment block.
    const plain = createLaunchAgent({ repo: dir, node: process.execPath, stateDirectory: join(dir, 's2'), logDirectory: join(dir, 'l2') })
    assert.doesNotMatch(plain, /EnvironmentVariables/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the generator CLI writes a plist usable by plutil -lint', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'goal-launchagent-cli-'))
  try {
    const repo = join(import.meta.dirname, '..')
    const file = join(dir, 'agent.plist')
    execFileSync(process.execPath, [
      join(repo, 'scripts/generate-launchagent.mjs'),
      '--repo', repo,
      '--state', join(dir, 'state'),
      '--logs', join(dir, 'logs'),
      '--out', file,
    ], { encoding: 'utf8' })
    const plist = await readFile(file, 'utf8')
    assert.match(plist, /<key>RunAtLoad<\/key>/)
    assert.equal(execFileSync('plutil', ['-lint', file], { encoding: 'utf8' }).trim(), `${file}: OK`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
