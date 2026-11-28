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
