import { createHash } from 'node:crypto'
import { constants, lstatSync, realpathSync } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, rename, rmdir, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { atomicTmpPath } from '../common/atomic-write.ts'
import { stateDir } from '../common/config.ts'

export const CONTEXT_FILE_TTL_MS = 86_400_000
const SWEEP_INTERVAL = 15 * 60_000
const sessions = /^[a-f0-9]{16}$/
const archives = /^(?:[a-f0-9]{64}|session-[a-f0-9-]+)\.md$/
const digest = (value: string) => createHash('sha256').update(value).digest('hex')

/** ACP mounts this before the first write. Keep ordinary paths stable (e.g.
 * macOS /var); a configured symlink points directly at the selected disk. */
export function defaultContextTransferDir(baseStateDir = stateDir()): string {
  const path = join(baseStateDir, 'context-transfer')
  try {
    return lstatSync(path).isSymbolicLink() ? realpathSync(path) : path
  } catch { return path } // first use or unavailable disk; writes validate the root
}

export function sessionTransferDir(sessionKey: string, root = defaultContextTransferDir()): string {
  return join(root, digest(sessionKey).slice(0, 16))
}

async function resolveRoot(create: boolean) {
  const path = join(stateDir(), 'context-transfer')
  if (create) await mkdir(path, { recursive: true, mode: 0o700 })
  if (!(await stat(path)).isDirectory()) throw new Error('Invalid context transfer directory')
  const root = await realpath(path)
  const linked = (await lstat(path)).isSymbolicLink()
  return { root, linked, display: linked ? root : path }
}

// Below the configured root no component may redirect, even to another session.
async function directory(dir: string) {
  const info = await lstat(dir)
  if (!info.isDirectory() || await realpath(dir) !== dir) throw new Error('Invalid transfer subdirectory')
  return info
}

export async function transferReceipt(sessionKey: string): Promise<string | undefined> {
  try {
    const { root } = await resolveRoot(false)
    const dir = sessionTransferDir(sessionKey, root)
    const info = await directory(dir)
    return digest(JSON.stringify([dir, info.dev, info.ino]))
  } catch { return undefined }
}

const sweeps = new Map<string, { next: number; pending?: Promise<number> }>()

async function prune(root: string, now: number, legacy: boolean): Promise<number> {
  let removed = 0
  async function visit(dir: string, depth: number) {
    await directory(dir)
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      try {
        if (entry.isDirectory() && (depth === 0 ? sessions.test(entry.name) : legacy)) {
          await visit(path, depth + 1)
          await rmdir(path) // only if still empty
        } else if (entry.isFile() && (archives.test(entry.name) || legacy && entry.name.endsWith('.md'))) {
          const info = await lstat(path)
          if (!info.isFile() || info.nlink !== 1 || now - info.mtimeMs <= CONTEXT_FILE_TTL_MS) continue
          await directory(dir)
          await unlink(path)
          removed++
        }
      } catch { continue } // already gone, redirected or busy
    }
  }
  await visit(root, 0)
  return removed
}

function scheduleSweep(root: string, now: number, maintenance = false, legacy = false): Promise<number> {
  const current = sweeps.get(root)
  if (current?.pending) return current.pending
  if (!maintenance && current && current.next > now) return Promise.resolve(0)
  for (const [key, state] of sweeps) if (!state.pending && state.next <= now) sweeps.delete(key)
  const state = { next: now + SWEEP_INTERVAL, pending: undefined as Promise<number> | undefined }
  sweeps.set(root, state)
  state.pending = prune(root, now, legacy).catch(() => 0).finally(() => { state.pending = undefined })
  return state.pending
}

/** Explicit dated maintenance supports the old private markdown tree.
 * Automatic writes and external disks only collect adapter-shaped archives. */
export async function sweepContextTransfers(now?: number): Promise<number> {
  try {
    const { root, linked } = await resolveRoot(false)
    return scheduleSweep(root, now ?? Date.now(), now !== undefined, !linked && now !== undefined)
  } catch { return 0 }
}

async function renewFile(dir: string, file: string, body: string): Promise<boolean> {
  const info = await lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!info) return false
  if (!info.isFile() || info.nlink !== 1 || info.size !== Buffer.byteLength(body)) throw new Error('Invalid transfer file')
  const fd = await open(file, (process.platform === 'win32' ? constants.O_RDWR : constants.O_RDONLY) | (constants.O_NOFOLLOW ?? 0))
  try {
    const target = await fd.stat()
    if (target.ino !== info.ino || target.dev !== info.dev || !target.isFile() || target.nlink !== 1 ||
      await fd.readFile('utf8') !== body) throw new Error('Unexpected transfer content')
    await directory(dir)
    const now = new Date()
    await fd.utimes(now, now)
    return true
  } finally { await fd.close() }
}

async function publish(dir: string, file: string, body: string) {
  await mkdir(dir, { mode: 0o700 }).catch(error => {
    if (error.code !== 'EEXIST') throw error
  })
  const parent = await directory(dir)
  if (await renewFile(dir, file, body)) return
  const temp = atomicTmpPath(file)
  const fd = await open(temp, 'wx', process.platform === 'win32' ? 0o600 : 0o400)
  try {
    try {
      const current = await directory(dir)
      if (current.ino !== parent.ino || current.dev !== parent.dev) throw new Error('Transfer directory changed')
      await fd.writeFile(body)
    } finally { await fd.close() }
    await directory(dir)
    if (await renewFile(dir, file, body)) return
    try { await rename(temp, file) } catch (error) {
      if (!await renewFile(dir, file, body)) throw error
    }
  } finally {
    await directory(dir).then(() => unlink(temp)).catch(() => {})
  }
}

// Identical concurrent spills must not replace a file while a sibling
// validates its inode. Coalesce the publication, never the per-request pointer.
const publishing = new Map<string, Promise<void>>()

async function publishOnce(dir: string, file: string, body: string) {
  const current = publishing.get(file)
  if (current) return current
  const pending = publish(dir, file, body).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return publish(dir, file, body) // another host pruned an empty directory
  }).finally(() => publishing.delete(file))
  publishing.set(file, pending)
  return pending
}

/** Deterministic paths keep identical requests stable for steer detection. */
export async function writeContextTransferFile(sessionKey: string, body: string): Promise<string | null> {
  try {
    const { root, display } = await resolveRoot(true)
    await scheduleSweep(root, Date.now())
    const dir = sessionTransferDir(sessionKey, root)
    const name = digest(JSON.stringify(sessionKey) + body) + '.md'
    const file = join(dir, name)
    await publishOnce(dir, file, body)
    await directory(dir)
    const pointer = join(sessionTransferDir(sessionKey, display), name)
    return await realpath(pointer) === file ? pointer : null
  } catch { return null }
}
