// Tool-card seat badges: `(run, step)` → which seat (planner / executor) ran it.
//
// The host resolves the attribution while a step is replayed (its recording knows
// which model was driving then); the card only knows its own `{ run, step }`
// arguments, so this fetches the run's small table once and shares it between
// every card in the transcript.
//
// Deliberately React-free: the tool-card modules run under plain ESM in tests,
// where `require('react')` does not exist. Cards subscribe with their own lazy
// `react()` handle (see toolview/runtime.ts).
import { getJson } from '../api.ts'
import { isScrollActive, onScrollIdle } from '../scroll-guard.ts'
import type { ToolSeatEntry, ToolSeatsResponse } from './types.ts'

const runs = new Map<string, Record<string, ToolSeatEntry>>()
const fetchedAt = new Map<string, number>()
const inFlight = new Set<string>()
const listeners = new Set<() => void>()
const runListeners = new Map<string, Set<() => void>>()
const pendingScrollRuns = new Set<string>()
let unbindScrollIdle: (() => void) | null = null
/** A live turn keeps adding steps; refetch this often while a card misses. */
const REFETCH_MS = 3000
/** Older empty runs rarely gain steps retroactively; avoid 3s churn when scrolling past them. */
const EMPTY_REFETCH_MS = 30_000
/**
 * Tables kept in memory: the same number of runs the host keeps attribution
 * for (`MAX_RUNS` in features/orchestration/tool-seats.ts). A long session runs
 * hundreds of turns, and an older table could never be refreshed anyway; an
 * evicted run is simply fetched again when one of its cards asks.
 */
const MAX_CACHED_RUNS = 16

function emit(run: string): void {
  for (const listener of [...listeners]) listener()
  const scoped = runListeners.get(run)
  if (scoped !== undefined) {
    for (const listener of [...scoped]) listener()
  }
}

function scheduleScrollFlush(run: string): void {
  if (pendingScrollRuns.size >= MAX_CACHED_RUNS && !pendingScrollRuns.has(run)) {
    const oldest = pendingScrollRuns.values().next().value
    if (oldest !== undefined) pendingScrollRuns.delete(oldest)
  }
  pendingScrollRuns.add(run)
  if (unbindScrollIdle !== null) return
  unbindScrollIdle = onScrollIdle(() => {
    const unbind = unbindScrollIdle
    unbindScrollIdle = null
    unbind?.()
    const toFetch = [...pendingScrollRuns]
    pendingScrollRuns.clear()
    for (const r of toFetch) {
      if (runListeners.size === 0 || (runListeners.get(r)?.size ?? 0) > 0) {
        fetchRun(r)
      }
    }
  })
}

function fetchRun(run: string): void {
  if (run === '' || inFlight.has(run)) return
  if (isScrollActive()) {
    scheduleScrollFlush(run)
    return
  }
  inFlight.add(run)
  void (async () => {
    try {
      const res = await getJson<ToolSeatsResponse>(`/plugins/agy-link/tool-seats?run=${encodeURIComponent(run)}`)
      if (res !== null && res.disabled === true) {
        // Orchestration is switched off: cache an empty table stamped in the
        // future so the empty-table TTL never re-asks for a run that can have no
        // seats (issue #269). A page reload clears it, and `reset…ForTests` too.
        runs.set(run, {})
        fetchedAt.set(run, Number.MAX_SAFE_INTEGER)
        emit(run)
        return
      }
      if (res !== null && res.seats !== undefined) {
        runs.set(run, res.seats)
        fetchedAt.set(run, Date.now())
        while (runs.size > MAX_CACHED_RUNS) {
          const oldest = runs.keys().next().value
          if (oldest === undefined) break
          runs.delete(oldest)
          fetchedAt.delete(oldest)
        }
        emit(run)
      }
    } catch {
      // Badges are cosmetic; a missed fetch only means no chip on the card.
    } finally {
      inFlight.delete(run)
    }
  })()
}

/**
 * The seat entry for one card, fetching the run's table on first use.
 * @param run - mirror run id from the card's arguments; `''` when absent.
 * @param step - agy step index; `-1` when absent.
 */
export function toolSeatFor(run: string, step: number): ToolSeatEntry | undefined {
  if (run === '' || step < 0) return undefined
  const table = runs.get(run)
  const entry = table?.[String(step)]
  if (entry !== undefined) return entry
  if (table === undefined) {
    fetchRun(run)
    return undefined
  }
  const at = fetchedAt.get(run) ?? 0
  const ttl = Object.keys(table).length === 0 ? EMPTY_REFETCH_MS : REFETCH_MS
  if (Date.now() - at > ttl) fetchRun(run)
  return undefined
}

/** Subscribe to seat table updates, optionally scoped to one `run` id. */
export function subscribeToolSeats(listener: () => void, run?: string): () => void {
  if (run !== undefined && run !== '') {
    let set = runListeners.get(run)
    if (set === undefined) {
      set = new Set()
      runListeners.set(run, set)
    }
    set.add(listener)
    return () => {
      set.delete(listener)
      if (set.size === 0) runListeners.delete(run)
    }
  }
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Test-only: drop every cached table. */
export function resetToolSeatsClientForTests(): void {
  runs.clear()
  fetchedAt.clear()
  inFlight.clear()
  listeners.clear()
  runListeners.clear()
  pendingScrollRuns.clear()
  if (unbindScrollIdle !== null) {
    unbindScrollIdle()
    unbindScrollIdle = null
  }
}