// Bounded, phase-aware retry coordinator for agy DB step fields (issue #408).
//
// A streaming event can arrive before agy's SQLite WAL flushed the step row:
// the first read misses and records the 500ms negative cache, so the follow-up
// DONE/final event for the same step hit the SAME miss and the field was lost
// for good. Each read now waits briefly and retries with `forceRefresh`, and
// concurrent readers of one (conversation, step, field) share one attempt.

/** 0 = step still ACTIVE, 1 = DONE/ERROR, 2 = the run's final `result` event. */
export type StepFieldPhase = 0 | 1 | 2

export interface StepFieldRead<T> {
  /** Stable coalescing key, e.g. `${conversationId}|${stepIndex}|thoughts`. */
  readonly key: string
  readonly phase: StepFieldPhase
  /** The underlying cache read; `forceRefresh` bypasses only the negative cache. */
  readonly read: (forceRefresh: boolean) => Promise<T | null>
}

/** First retry delay; later attempts back off by +40ms up to the cap. */
export const STEP_FIELD_FIRST_RETRY_MS = 40
export const STEP_FIELD_MAX_BACKOFF_MS = 120

/**
 * Attempts per phase. A still-ACTIVE thought step is not expected to be in the
 * DB yet (1 read), DONE gets the old immediate/60ms/100ms three chances, and
 * the final result event gets the full bounded budget.
 */
const ATTEMPTS: Readonly<Record<'toolArgs' | 'thoughts', Readonly<Record<StepFieldPhase, number>>>> = {
  toolArgs: { 0: 2, 1: 3, 2: 8 },
  thoughts: { 0: 1, 1: 3, 2: 8 },
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export class StepFieldRetry {
  private readonly pending = new Map<string, Promise<unknown>>()

  /** Read one field, coalescing concurrent callers and retrying eager misses. */
  async read<T>(kind: 'toolArgs' | 'thoughts', input: StepFieldRead<T>): Promise<T | null> {
    const running = this.pending.get(input.key)
    if (running !== undefined) return (await running) as T | null
    const job = this.run(kind, input).finally(() => {
      if (this.pending.get(input.key) === job) this.pending.delete(input.key)
    })
    this.pending.set(input.key, job)
    return (await job) as T | null
  }

  private async run<T>(kind: 'toolArgs' | 'thoughts', input: StepFieldRead<T>): Promise<T | null> {
    const attempts = ATTEMPTS[kind][input.phase]
    let backoff = STEP_FIELD_FIRST_RETRY_MS
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) {
        await delay(backoff)
        backoff = Math.min(STEP_FIELD_MAX_BACKOFF_MS, backoff + STEP_FIELD_FIRST_RETRY_MS)
      }
      const value = await input.read(attempt > 0)
      if (value !== null && value !== undefined) return value
    }
    return null
  }

  /** Drop coalescing state (tests / run settle). */
  clear(): void {
    this.pending.clear()
  }
}

/** Shared coordinator used by the span driver. */
export const stepFieldRetry = new StepFieldRetry()
