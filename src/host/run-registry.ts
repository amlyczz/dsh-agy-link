// The registry of live run recordings: which runs are kept for continuation
// spans, which are pinned while a span drives them, and when one is evicted.
//
// Split from recording.ts, which is the event log of ONE run; this is the
// bookkeeping across runs. The dependency points one way — the registry
// constructs recordings — so importers take RunRegistry from here.
import { RunRecording } from './recording.ts'

const MAX_RETAINED_RUNS = 8

/**
 * Bounded registry keeping the most recent runs for continuation spans.
 *
 * Eviction is deliberately conservative: a run is only dropped when it is
 * SETTLED, UNPINNED and is not the most recently used entry. A wedged agy
 * tool step can keep a run alive for hours while other DSH sessions create
 * their own runs (flash-blast incident, 2026-10-10): a pure FIFO cap evicted
 * that run mid-flight, and the mirror call the span had already queued —
 * `agy_tool({run, step})` — could no longer be resolved, so the model lost
 * the tool result and burned the turn debugging the bridge instead.
 */
export class RunRegistry {
  private readonly runs = new Map<string, RunRecording>()
  /** runId -> pin count while a span is actively driving that recording. */
  private readonly pinned = new Map<string, number>()

  create(): RunRecording {
    const rec = new RunRecording()
    this.remember(rec)
    return rec
  }

  /**
   * Insert a run, or refresh one that is about to be consumed again (a
   * continuation span re-registers its recording so a long-lived run is the
   * most recent entry and survives the eviction that follows its cut).
   */
  remember(rec: RunRecording): void {
    // Map.set keeps an existing key's original position, so delete first to
    // make this a true most-recently-used refresh.
    if (this.runs.has(rec.runId)) this.runs.delete(rec.runId)
    this.runs.set(rec.runId, rec)
    this.evict()
  }

  get(runId: string): RunRecording | undefined {
    return this.runs.get(runId)
  }

  /**
   * Pin a run for the duration of a span drive. Pinned (and unsettled) runs
   * are exempt from eviction, so a span that waits hours for a wedged tool
   * step can still resolve the mirror calls it emits afterwards.
   */
  pin(runId: string): void {
    this.pinned.set(runId, (this.pinned.get(runId) ?? 0) + 1)
  }

  unpin(runId: string): void {
    const n = this.pinned.get(runId)
    if (n === undefined) return
    if (n <= 1) this.pinned.delete(runId)
    else this.pinned.set(runId, n - 1)
  }

  /** Drop a settled run early (called when its final span finished stop). */
  forget(runId: string): void {
    this.runs.delete(runId)
    this.pinned.delete(runId)
  }

  /** Retained run ids, oldest first (diagnostics / tests). */
  get runIds(): readonly string[] {
    return [...this.runs.keys()]
  }

  /** Number of retained runs. */
  get size(): number {
    return this.runs.size
  }

  /** Number of currently pinned run ids (diagnostics / tests). */
  get pinnedCount(): number {
    return this.pinned.size
  }

  /**
   * Trim back to the cap without ever breaking an in-flight run: evict the
   * oldest SETTLED, UNPINNED entry, never the most recent one (the next
   * mirror dispatch or continuation addresses it). Live (unsettled) and
   * pinned runs are exempt, so the registry may temporarily exceed the cap
   * while several runs are in flight — strictly better than failing a replay.
   */
  private evict(): void {
    while (this.runs.size > MAX_RETAINED_RUNS) {
      let newest: string | undefined
      for (const id of this.runs.keys()) newest = id
      let victim: string | undefined
      for (const [id, rec] of this.runs) {
        if (id === newest) continue
        if (!rec.isSettled) continue
        if (this.pinned.has(id)) continue
        victim = id
        break
      }
      if (victim === undefined) return
      this.runs.delete(victim)
    }
  }
}
