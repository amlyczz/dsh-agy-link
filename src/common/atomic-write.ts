// Atomic file replacement with a UNIQUE per-write temp name.
//
// Several DSH host processes (web + headless) share state and credential files.
// A pid + monotonic sequence + random suffix makes every temp unique so
// concurrent writers never share one, while retry-safe rename gives an atomic
// swap and `finally` guarantees cleanup of only this call's temp file.
import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { renameWithRetrySync, safeUnlinkAsync, safeUnlinkSync, sleepAsync } from './file-lock.ts'

let seq = 0

/** Unique temp path beside `file` (same directory, so rename stays atomic). */
export function atomicTmpPath(file: string): string {
  const rand = Math.random().toString(36).slice(2, 8)
  return file + '.' + process.pid + '.' + (seq++).toString(36) + '.' + rand + '.tmp'
}

/** Write `data` to `file` atomically; on any failure remove only our own temp file. */
export function writeFileAtomicSync(file: string, data: string | Uint8Array, mode = 0o600): void {
  const tmp = atomicTmpPath(file)
  let renamed = false
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(tmp, data, typeof data === 'string' ? { encoding: 'utf8', mode } : { mode })
    renameWithRetrySync(tmp, file)
    renamed = true
  } finally {
    if (!renamed) safeUnlinkSync(tmp)
  }
}

/** Write `data` to a unique temp file beside `file` asynchronously without renaming yet. */
export async function writeTempFileAsync(file: string, data: string | Uint8Array, mode = 0o600): Promise<string> {
  const tmp = atomicTmpPath(file)
  let ready = false
  try {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(tmp, data, typeof data === 'string' ? { encoding: 'utf8', mode } : { mode })
    ready = true
    return tmp
  } finally {
    if (!ready) await safeUnlinkAsync(tmp)
  }
}

/** Write `data` to `file` atomically without blocking the event loop. */
export async function writeFileAtomic(file: string, data: string | Uint8Array, mode = 0o600): Promise<void> {
  const tmp = await writeTempFileAsync(file, data, mode)
  let renamed = false
  try {
    let lastErr: unknown
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await rename(tmp, file)
        renamed = true
        return
      } catch (err) {
        lastErr = err
        const code = (err as NodeJS.ErrnoException)?.code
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

/** Best-effort boolean wrapper around `writeFileAtomicSync` (never throws). */
export function tryWriteFileAtomic(file: string, data: string, mode = 0o600): boolean {
  try {
    writeFileAtomicSync(file, data, mode)
    return true
  } catch {
    return false
  }
}
