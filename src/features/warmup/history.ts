// Warmup cooldown history: durable per-key timestamps with write-then-rename
// persistence. Re-reads before deciding so web + headless hosts do not fire the
// same probe twice.
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tryWriteFileAtomic } from '../../common/atomic-write.ts'
import { stateDir } from '../../common/config.ts'
import { THIRTY_DAYS_MS } from './policy.ts'

export class WarmupHistoryStore {
  private history = new Map<string, number>()
  private filePath: string
  private loadedMtimeMs = -1
  private loadedSize = -1

  constructor(filePath?: string) {
    this.filePath = filePath ?? join(stateDir(), 'warmup-history.json')
    this.load()
  }

  load(): void {
    try {
      if (!existsSync(this.filePath)) {
        this.loadedMtimeMs = -1
        this.loadedSize = -1
        return
      }
      const st = statSync(this.filePath)
      if (st.mtimeMs === this.loadedMtimeMs && st.size === this.loadedSize) {
        return
      }
      const raw = readFileSync(this.filePath, 'utf8')
      const data = JSON.parse(raw) as Record<string, unknown>
      if (data && typeof data === 'object') {
        // Reject non-numeric / NaN timestamps: `now - NaN < cooldown` is
        // false, which would silently bypass every cooldown.
        const next = new Map<string, number>()
        for (const [key, value] of Object.entries(data)) {
          if (typeof value === 'number' && Number.isFinite(value)) next.set(key, value)
        }
        this.history = next
        this.loadedMtimeMs = st.mtimeMs
        this.loadedSize = st.size
      }
    } catch {
      // best-effort load
    }
  }

  /**
   * Persist, pruning against the SAME clock the caller recorded with.
   * Pruning with the real clock instead made the store time-bomb: a schedule
   * anchor written at a synthetic/older `now` (tests, a host with a skewed
   * clock) disappeared as soon as real time moved 30 days past it, which
   * re-fired the daily warmup (issue #418).
   */
  save(now = Date.now()): void {
    this.pruneOldEntries(now)
    const obj = Object.fromEntries(this.history.entries())
    tryWriteFileAtomic(this.filePath, JSON.stringify(obj, null, 2))
    try {
      const st = statSync(this.filePath)
      this.loadedMtimeMs = st.mtimeMs
      this.loadedSize = st.size
    } catch {
      this.loadedMtimeMs = -1
      this.loadedSize = -1
    }
  }

  checkCooldown(key: string, cooldownMs: number, now = Date.now()): boolean {
    // Re-read before deciding so a web host and a headless host sharing
    // pool.json do not each fire the same warmup probe.
    this.load()
    const last = this.history.get(key)
    if (last === undefined) return false
    return now - last < cooldownMs
  }

  /** Latest timestamp for `key`, re-read from disk (cross-host / post-restart). */
  lastRecordedAt(key: string): number | undefined {
    this.load()
    return this.history.get(key)
  }

  record(key: string, now = Date.now()): void {
    // Re-read disk first so concurrent web + headless hosts never clobber each other's warmup timestamps.
    this.load()
    this.history.set(key, now)
    this.save(now)
  }

  hasPrefix(prefix: string): boolean {
    this.load()
    for (const key of this.history.keys()) {
      if (key.startsWith(prefix)) return true
    }
    return false
  }

  delete(key: string): void {
    this.load()
    if (this.history.delete(key)) this.save()
  }

  deleteByPrefix(prefix: string): void {
    this.load()
    let changed = false
    for (const key of [...this.history.keys()]) {
      if (key === prefix || key.startsWith(`${prefix}:`)) {
        this.history.delete(key)
        changed = true
      }
    }
    if (changed) this.save()
  }

  pruneOldEntries(now = Date.now()): void {
    const cutoff = now - THIRTY_DAYS_MS
    for (const [k, ts] of this.history.entries()) {
      if (ts < cutoff) {
        this.history.delete(k)
      }
    }
  }

  /** In-memory timestamp map snapshot for read-only UI status derivation (no disk I/O). */
  entriesSnapshot(): ReadonlyMap<string, number> {
    return new Map(this.history)
  }

  clear(): void {
    this.history.clear()
    this.save()
  }
}
