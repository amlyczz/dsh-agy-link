import { createHash } from 'node:crypto'
import { lstat, mkdir, readdir, rename, rm, rmdir, unlink, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { atomicTmpPath } from '../common/atomic-write.ts'
import { stateDir } from '../common/config.ts'

export const CONTEXT_FILE_TTL_MS = 86_400_000

/** ACP starts before a session is selected. Only its persistent process mounts this parent. */
export function defaultContextTransferDir(baseStateDir = stateDir()): string {
  return join(baseStateDir, 'context-transfer')
}

export function sessionTransferDir(sessionKey: string): string {
  return join(defaultContextTransferDir(), createHash('sha256').update(sessionKey).digest('hex').slice(0, 16))
}

async function isDirectory(dir: string): Promise<boolean> {
  return (await lstat(dir).catch(() => null))?.isDirectory() === true
}

export async function hasTransferDir(sessionKey: string): Promise<boolean> {
  return await isDirectory(defaultContextTransferDir()) && await isDirectory(sessionTransferDir(sessionKey))
}

/** Sweep only this adapter's transfer tree. A configured media directory may contain user files. */
export async function sweepContextTransfers(now = Date.now()): Promise<number> {
  const root = defaultContextTransferDir()
  async function sweep(dir: string): Promise<number> {
    if (!await isDirectory(dir)) return 0
    let removed = 0
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        removed += await sweep(path)
        // rmdir cannot remove a directory containing a concurrent writer's file.
        await rmdir(path).catch(() => undefined)
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        try {
          const st = await lstat(path)
          if (st.isFile() && now - st.mtimeMs > CONTEXT_FILE_TTL_MS) {
            await unlink(path)
            removed++
          }
        } catch { /* busy or already removed; retry on the next sweep */ }
      }
    }
    return removed
  }
  return sweep(root)
}

async function renewFile(file: string): Promise<boolean> {
  if (!(await lstat(file).catch(() => null))?.isFile()) return false
  const now = new Date()
  try {
    await utimes(file, now, now)
    return true
  } catch {
    // Some platforms deny touching read-only files. Recheck after a concurrent sweep.
    return (await lstat(file).catch(() => null))?.isFile() === true
  }
}

/** Stable content paths keep identical in-flight requests identical for steer
 * detection. Atomic replacement also refreshes the lifetime of a re-sent file. */
export async function writeContextTransferFile(sessionKey: string, body: string): Promise<string | null> {
  const dir = sessionTransferDir(sessionKey)
  const hash = createHash('sha256').update(JSON.stringify(sessionKey)).update(body).digest('hex')
  const file = join(dir, hash + '.md')
  const temp = atomicTmpPath(file) + '.md'
  try {
    await mkdir(defaultContextTransferDir(), { recursive: true, mode: 0o700 })
    if (!await isDirectory(defaultContextTransferDir())) return null
    await sweepContextTransfers()
    await mkdir(dir, { recursive: true, mode: 0o700 })
    if (!await isDirectory(dir)) return null
    if (await renewFile(file)) return file
    try {
      await writeFile(temp, body, { flag: 'wx', mode: 0o400 })
    } catch (error) {
      // A concurrent sweep can prune the empty session directory before open.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      await mkdir(dir, { recursive: true, mode: 0o700 })
      if (!await hasTransferDir(sessionKey)) return null
      await writeFile(temp, body, { flag: 'wx', mode: 0o400 })
    }
    try {
      await rename(temp, file)
    } catch (error) {
      // Existing read-only file on Windows or concurrent writer won the race: renew lease and keep deterministic path.
      if (!await renewFile(file)) throw error
      await rm(temp, { force: true }).catch(() => {})
    }
    return file
  } catch {
    await rm(temp, { force: true }).catch(() => {})
    return null
  }
}
