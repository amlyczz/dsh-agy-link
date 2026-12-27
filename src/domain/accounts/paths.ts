// Account-pool filesystem paths and the crash-safe atomic JSON writer.
import { randomBytes } from 'node:crypto'
import { statSync, writeFileSync } from 'node:fs'
import { rename, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { renameWithRetrySync, safeUnlinkAsync, safeUnlinkSync, sleepAsync } from '../../common/file-lock.ts'

function tempPathFor(file: string): string {
  const dir = dirname(file)
  return join(dir, '.' + basename(file) + '.' + process.pid + '.' + randomBytes(6).toString('hex') + '.tmp')
}

export function writeJsonAtomic(file: string, body: string, opts?: { prevalidated?: boolean }): void {
  const tmp = tempPathFor(file)
  const expectedBytes = Buffer.byteLength(body, 'utf8')
  let renamed = false
  try {
    writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    if (statSync(tmp).size !== expectedBytes) {
      throw new Error(`atomic write truncated: expected ${expectedBytes} bytes for ${basename(file)}`)
    }
    if (!opts?.prevalidated) JSON.parse(body)
    renameWithRetrySync(tmp, file)
    renamed = true
  } finally {
    if (!renamed) safeUnlinkSync(tmp)
  }
}

/** Write and validate JSON to a unique temp file beside `file` without renaming yet. */
export async function writeJsonTempAsync(
  file: string,
  body: string,
  opts?: { prevalidated?: boolean },
): Promise<string> {
  const tmp = tempPathFor(file)
  const expectedBytes = Buffer.byteLength(body, 'utf8')
  let ready = false
  try {
    await writeFile(tmp, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    const info = await stat(tmp)
    if (info.size !== expectedBytes) {
      throw new Error(`atomic write truncated: expected ${expectedBytes} bytes for ${basename(file)}`)
    }
    if (!opts?.prevalidated) JSON.parse(body)
    ready = true
    return tmp
  } finally {
    if (!ready) await safeUnlinkAsync(tmp)
  }
}

/** Async non-blocking equivalent of `writeJsonAtomic`. */
export async function writeJsonAtomicAsync(file: string, body: string, opts?: { prevalidated?: boolean }): Promise<void> {
  const tmp = await writeJsonTempAsync(file, body, opts)
  let renamed = false
  try {
    let lastErr: unknown
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await rename(tmp, file)
        renamed = true
        return
      } catch (e) {
        lastErr = e
        const code = (e as NodeJS.ErrnoException)?.code
        if (attempt < 4 && (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES')) {
          await sleepAsync(25 * (attempt + 1))
          continue
        }
        break
      }
    }
    throw lastErr
  } finally {
    if (!renamed) await safeUnlinkAsync(tmp)
  }
}

export function defaultPoolDir(home?: string): string {
  if (home === undefined && process.env.DSH_STATE_DIR) {
    return join(process.env.DSH_STATE_DIR, 'agy-accounts')
  }
  const effectiveHome = home ?? homedir()
  const norm = effectiveHome.replace(/\\/g, '/')
  const marker = '/.dsh/agy-accounts/'
  const idx = norm.indexOf(marker)
  if (idx !== -1) {
    const realHome = effectiveHome.slice(0, idx)
    return join(realHome, '.dsh', 'agy-accounts')
  }
  return join(effectiveHome, '.dsh', 'agy-accounts')
}
