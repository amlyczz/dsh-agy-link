// Polling store behind the 编排 panel.
//
// One fetch per tick of `/plugins/agy-link/orchestration`, shared by everything
// on screen: the panel body and the header chip read the same snapshot, so a
// live turn costs one request per tick, not one per component.
import { base, STATUS_TIMEOUT_MS, timedSignal, win } from '../api.ts'
import { useEffect, useState } from '../react.ts'
import { isScrollActive, onScrollIdle } from '../scroll-guard.ts'
import type { OrchestrationResponse, OrchestrationSnapshot } from './types.ts'

/** Fast enough to feel live while a turn streams, cheap because it is one GET. */
const LIVE_POLL_MS = 1200
const IDLE_POLL_MS = 5000
/**
 * Consecutive failed reads (no snapshot ever seen) before the page stops
 * spinning and says why. A host that predates the route answers 404 forever —
 * typically a DSH process started before the plugin was updated, so the
 * browser runs the new client against the old in-memory host bundle.
 */
export const UNAVAILABLE_AFTER_FAILURES = 3

export interface OrchestrationState {
  snapshot: OrchestrationSnapshot | null
  loaded: boolean
  /** True once the first load failed `UNAVAILABLE_AFTER_FAILURES` times in a row. */
  unavailable: boolean
}

let state: OrchestrationState = { snapshot: null, loaded: false, unavailable: false }
const listeners = new Set<() => void>()
let currentSession = ''
let timer: ReturnType<typeof setTimeout> | null = null
let inFlight = false
let failures = 0
/**
 * The host answered `disabled`: `showOrchestration` is off, so every poll would
 * rebuild a snapshot nobody can render. Set once, cleared on session change and
 * on a manual refresh (the toggle may have been flipped back on).
 */
let disabledByHost = false
let lastEtag: string | null = null
let lastSnapshotJson: string | null = null
let pendingEmit = false
let cancelScrollIdle: (() => void) | null = null

function emit(): void {
  for (const listener of [...listeners]) listener()
}

function clearDeferredEmit(): void {
  pendingEmit = false
  if (cancelScrollIdle !== null) {
    cancelScrollIdle()
    cancelScrollIdle = null
  }
}

function scheduleEmit(): void {
  if (isScrollActive()) {
    pendingEmit = true
    if (cancelScrollIdle === null) {
      cancelScrollIdle = onScrollIdle(() => {
        const unbind = cancelScrollIdle
        cancelScrollIdle = null
        unbind?.()
        if (pendingEmit) {
          pendingEmit = false
          emit()
        }
      })
    }
    return
  }
  clearDeferredEmit()
  emit()
}

function schedule(ms: number): void {
  if (timer !== null) clearTimeout(timer)
  const handle = setTimeout(() => {
    timer = null
    void poll()
  }, ms)
  // Node timers have unref(); browser timers do not.
  ;(handle as unknown as { unref?: () => void }).unref?.()
  timer = handle
}

function noteFailure(): void {
  failures += 1
  // Keep the previous snapshot on screen: the host may be mid-restart. Only a
  // page that has never loaded turns its spinner into an explanation.
  if (state.snapshot === null && failures >= UNAVAILABLE_AFTER_FAILURES && !state.unavailable) {
    state = { ...state, unavailable: true }
    scheduleEmit()
  }
}

async function poll(): Promise<void> {
  if (inFlight || currentSession === '') return
  if ((win.document as { hidden?: boolean } | undefined)?.hidden === true) {
    if (currentSession !== '' && listeners.size > 0) {
      schedule(state.snapshot?.live === true ? LIVE_POLL_MS : IDLE_POLL_MS)
    }
    return
  }
  const session = currentSession
  inFlight = true
  try {
    const init: Record<string, unknown> = {}
    const signal = timedSignal(STATUS_TIMEOUT_MS)
    if (signal !== undefined) init.signal = signal
    if (lastEtag !== null) init.headers = { 'If-None-Match': lastEtag }
    const res = await win.fetch?.(
      `${base}/plugins/agy-link/orchestration?session=${encodeURIComponent(session)}`,
      init,
    ) as {
      ok?: boolean
      status?: number
      headers?: { get?: (name: string) => string | null }
      json?: () => Promise<unknown>
    } | undefined
    if (currentSession !== session) return
    if (!res) {
      noteFailure()
      return
    }
    if (res.status === 304) {
      failures = 0
      return
    }
    if (!res.ok) {
      noteFailure()
      return
    }
    const payload = (await res.json?.()) as OrchestrationResponse | null | undefined
    if (currentSession !== session) return
    if (payload?.disabled === true) {
      // Not a failure: stop the loop and leave the panel on its empty state.
      disabledByHost = true
      failures = 0
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      state = { snapshot: null, loaded: true, unavailable: false }
      scheduleEmit()
      return
    }
    if (payload && payload.orchestration !== undefined) {
      failures = 0
      const etag = res.headers?.get?.('etag') ?? res.headers?.get?.('ETag') ?? null
      lastEtag = typeof etag === 'string' && etag !== '' ? etag : null
      let nextJson: string | null = null
      try {
        nextJson = JSON.stringify(payload.orchestration)
      } catch {
        nextJson = null
      }
      if (state.loaded && !state.unavailable && nextJson !== null && nextJson === lastSnapshotJson) {
        return
      }
      lastSnapshotJson = nextJson
      state = { snapshot: payload.orchestration, loaded: true, unavailable: false }
      scheduleEmit()
      return
    }
    noteFailure()
  } catch {
    noteFailure()
  } finally {
    inFlight = false
    if (!disabledByHost && currentSession !== '' && listeners.size > 0) {
      schedule(state.snapshot?.live === true ? LIVE_POLL_MS : IDLE_POLL_MS)
    }
  }
}

/**
 * Subscribe a non-React consumer to one session's orchestration snapshot and
 * drive the shared poll loop for as long as any listener remains.
 */
function acquireOrchestration(sessionId: string, listener: () => void): () => void {
  listeners.add(listener)
  if (sessionId !== '' && sessionId !== currentSession) {
    currentSession = sessionId
    failures = 0
    disabledByHost = false
    lastEtag = null
    lastSnapshotJson = null
    clearDeferredEmit()
    state = { snapshot: null, loaded: false, unavailable: false }
    emit()
  }
  if (sessionId !== '' && sessionId === currentSession && !inFlight) void poll()
  let active = true
  return () => {
    if (!active) return
    active = false
    listeners.delete(listener)
    if (listeners.size === 0) {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      currentSession = ''
      failures = 0
      lastEtag = null
      lastSnapshotJson = null
      clearDeferredEmit()
      state = { snapshot: null, loaded: false, unavailable: false }
    }
  }
}

/** Non-React view of one session's orchestration snapshot, used by the session panel activity. */
export interface OrchestrationSnapshotSource {
  getSnapshot(): OrchestrationSnapshot | null
  isUnavailable(): boolean
  subscribe(listener: () => void): () => void
}

export function orchestrationSnapshotSource(sessionId: string): OrchestrationSnapshotSource {
  const own = (): boolean => sessionId !== '' && sessionId === currentSession
  return {
    getSnapshot: () => {
      return own() ? state.snapshot : null
    },
    isUnavailable: () => {
      return own() ? state.unavailable : false
    },
    subscribe: (listener) => acquireOrchestration(sessionId, listener),
  }
}

/**
 * Subscribe to one session's orchestration snapshot.
 * @param sessionId - the conversation's DSH session id; '' means "not connected".
 * @returns the snapshot (null until the first answer), whether the first load
 *   has given up, and a manual refresh.
 */
export function useOrchestration(sessionId: string, enabled = true): {
  snapshot: OrchestrationSnapshot | null
  loaded: boolean
  unavailable: boolean
  refresh: () => void
} {
  const [, setTick] = useState(0)
  useEffect(() => {
    // A disabled feature must not poll `/orchestration` at all (issue #269);
    // `enabled` is a dependency so toggling starts or stops the loop live.
    if (enabled === false) return undefined
    const listener = (): void => setTick((n) => n + 1)
    return acquireOrchestration(sessionId, listener)
  }, [sessionId, enabled])
  const own = sessionId !== '' && sessionId === currentSession
  return {
    snapshot: own ? state.snapshot : null,
    loaded: own ? state.loaded : false,
    unavailable: own ? state.unavailable : false,
    refresh: () => {
      failures = 0
      lastEtag = null
      disabledByHost = false
      if (state.unavailable) {
        state = { ...state, unavailable: false }
        emit()
      }
      void poll()
    },
  }
}

/** Test-only: drop the shared cache. */
export function resetOrchestrationDataForTests(): void {
  state = { snapshot: null, loaded: false, unavailable: false }
  currentSession = ''
  failures = 0
  disabledByHost = false
  lastEtag = null
  lastSnapshotJson = null
  clearDeferredEmit()
  if (timer !== null) {
    clearTimeout(timer)
    timer = null
  }
  listeners.clear()
  inFlight = false
}
