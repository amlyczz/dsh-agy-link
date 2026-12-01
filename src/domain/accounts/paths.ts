// Account-pool filesystem paths and the crash-safe atomic JSON writer.
import { randomBytes } from 'node:crypto'
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

/**
 * Write `body` to `file` without ever publishing a torn snapshot: a CSPRNG tmp
 * name opened exclusively (`wx`, mode `0600` owner-only), a JSON round-trip
 * check, then `rename` with retries. Two host processes persisting at once used
 * to collide on one fixed `.pool.json.tmp` and silently truncate the pool.
 */
function sleepBrief(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    const until = Date.now() + ms
    while (Date.now() < until) { /* fallback */ }
  }
}

export function writeJsonAtomic(file: string, body: string): void {
  const dir = dirname(file)
  const tmp = join(dir, '.' + basename(file) + '.' + process.pid + '.' + randomBytes(6).toString('hex') + '.tmp')
  writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  // Never rename a truncated/unparsable snapshot over the real file.
  JSON.parse(readFileSync(tmp, 'utf8'))
  let lastErr: unknown
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      renameSync(tmp, file)
      return
    } catch (e) {
      lastErr = e
      const code = (e as NodeJS.ErrnoException)?.code
      if (attempt < 4 && (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES')) {
        sleepBrief(25 * (attempt + 1))
        continue
      }
      break
    }
  }
  try {
    unlinkSync(tmp)
  } catch {
    // best effort
  }
  throw lastErr
}

export function defaultPoolDir(home?: string): string {
  if (home === undefined && process.env.DSH_STATE_DIR) {
    return join(process.env.DSH_STATE_DIR, 'agy-accounts')
  }
  const effectiveHome = home ?? homedir()
  // Guard against isolated sub-account environments where HOME/USERPROFILE
  // has been redirected into `<dshState>/agy-accounts/<accountId>`.
  const norm = effectiveHome.replace(/\\/g, '/')
  const marker = '/.dsh/agy-accounts/'
  const idx = norm.indexOf(marker)
  if (idx !== -1) {
    const realHome = effectiveHome.slice(0, idx)
    return join(realHome, '.dsh', 'agy-accounts')
  }
  return join(effectiveHome, '.dsh', 'agy-accounts')
}
