// Keyed de-duplication for fire-and-forget jobs (manual quota sync, warmup,
// catalog warm). Extracted from transport/http/routes/pool.ts, where three
// hand-rolled copies of the same bookkeeping lived as module-level state.
//
// Semantics preserved verbatim from those copies:
//   - The entry is owned by the REAL work, not by a short race: it is removed
//     when the work settles, and ALSO after `dedupMs`, so a genuinely wedged
//     dependency cannot block future clicks forever (a 30s race used to drop
//     the entry while `agy /usage` was still running, so the next click started
//     a second overlapping pipeline).
//   - Removal is identity-guarded: a stale job settling late must never delete
//     a newer entry that replaced it after the timeout.
//   - A whole-pool sweep (`IN_FLIGHT_ALL`) and any single-account job are
//     mutually exclusive in both directions.
//   - A rejected job never rejects the registry entry: callers answer
//     immediately and the outcome surfaces through pool state (`/status`).

/** Key of the whole-pool sweep. Exclusive with every per-account key. */
export const IN_FLIGHT_ALL = '__all__'

export class InFlightRegistry {
  private readonly jobs = new Map<string, Promise<void>>()

  constructor(private readonly dedupMs: number) {}

  /** The promise owning `key` right now, if any. */
  get(key: string): Promise<void> | undefined {
    return this.jobs.get(key)
  }

  get size(): number {
    return this.jobs.size
  }

  /** True when `key` is running, or when `key` and a running sweep overlap. */
  isBusy(key: string): boolean {
    if (this.jobs.has(key)) return true
    if (key === IN_FLIGHT_ALL && this.jobs.size > 0) return true
    return key !== IN_FLIGHT_ALL && this.jobs.has(IN_FLIGHT_ALL)
  }

  /**
   * Start `work` under `key`. Returns false (and does nothing) when `key` is
   * busy.
   */
  run(key: string, work: () => Promise<void>): boolean {
    if (this.isBusy(key)) return false
    let releaseTimer: ReturnType<typeof setTimeout> | undefined
    const entry: Promise<void> = work().catch(() => undefined).finally(() => {
      if (releaseTimer !== undefined) clearTimeout(releaseTimer)
      if (this.jobs.get(key) === entry) this.jobs.delete(key)
    })
    this.jobs.set(key, entry)
    releaseTimer = setTimeout(() => {
      if (this.jobs.get(key) === entry) this.jobs.delete(key)
    }, this.dedupMs)
    releaseTimer.unref?.()
    return true
  }
}

/** One job per slot: a second start while busy is dropped, not queued. */
export class SingleFlight {
  private job: Promise<void> | null = null

  get busy(): boolean {
    return this.job !== null
  }

  /** Start `work` unless one is running. Returns false when de-duplicated. */
  start(work: () => Promise<void>): boolean {
    if (this.job !== null) return false
    const job: Promise<void> = work().catch(() => undefined).finally(() => {
      if (this.job === job) this.job = null
    })
    this.job = job
    return true
  }
}
