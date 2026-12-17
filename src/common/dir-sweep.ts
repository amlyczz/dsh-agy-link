// Non-blocking directory sweep for the deferred maintenance pass. The pass runs
// on the host's event loop every 30 minutes; with a pool of isolated homes a
// synchronous readdir/stat/rm loop stalls every session for its whole length.
import type { Stats } from 'node:fs'
import { readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'

/** Shared by every sweep of one maintenance pass. */
export interface SweepRun {
  /** Set by the scheduler's stop function: sweeps end between entries. */
  stopped: boolean
  log: (msg: string, level?: 'info' | 'warn') => void
}

/**
 * Remove the entries of `dir` whose name matches and (when `expired` is given)
 * whose stat is expired. Missing directories count as empty; every other error
 * is logged and the sweep moves on. Never throws; returns how many were removed.
 */
export async function sweepDirAsync(
  dir: string,
  run: SweepRun,
  opts: { matches: (name: string) => boolean; expired?: (st: Stats) => boolean; recursive?: boolean },
): Promise<number> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (err) {
    if (!run.stopped && (err as NodeJS.ErrnoException).code !== 'ENOENT') run.log(`[agy-link] cleanup ${dir}: ${String(err)}`, 'warn')
    return 0
  }
  let removed = 0
  for (const name of names) {
    if (run.stopped) break
    if (!opts.matches(name)) continue
    const file = join(dir, name)
    try {
      if (opts.expired && !opts.expired(await stat(file))) continue
      if (run.stopped) break
      await rm(file, { force: true, recursive: opts.recursive === true })
      removed++
    } catch (err) {
      if (!run.stopped) run.log(`[agy-link] cleanup ${file}: ${String(err)}`, 'warn')
    }
  }
  return removed
}
