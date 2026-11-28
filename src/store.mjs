import { mkdir, open, rename, unlink } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'

export const stateDirectory = () => join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'opencode-goal-autoresume')
export async function createStore(directory = stateDirectory()) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const dir = await open(directory, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = await dir.stat()
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error('Unsafe state directory')
  } finally { await dir.close() }
  const file = join(directory, 'queue.json')
  return {
    async read() {
      let handle
      try {
        handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
        const stat = await handle.stat()
        if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error('Unsafe state file')
        const data = JSON.parse(await handle.readFile('utf8'))
        if (!Array.isArray(data)) throw new Error('Invalid state')
        return data
      } catch (error) { if (error.code === 'ENOENT') return []; throw error }
      finally { await handle?.close() }
    },
    async write(entries) {
      const temp = join(directory, `.queue-${randomUUID()}`)
      try {
        const handle = await open(temp, 'wx', 0o600)
        try { await handle.writeFile(JSON.stringify(entries)); await handle.sync() } finally { await handle.close() }
        await rename(temp, file)
      } finally { await unlink(temp).catch(() => {}) }
    },
  }
}
