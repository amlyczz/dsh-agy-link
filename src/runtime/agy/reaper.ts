// Idle & post-request process reaper for spawned `agy` CLI children.
// Extracted from process.ts to stay well within the module size budget and
// avoid circular imports (callers pass their own `kill` callback).

export const DEFAULT_AGY_REAPER_INTERVAL_MS = 120_000
export const DEFAULT_REQUEST_DONE_GRACE_MS = 5_000

export interface TrackedAgyProcess {
  pid: number
  startedAt: number
  lastActivityAt: number
  requestDone: boolean
  idleKillMs: number
  kill: () => void
}

export const trackedAgyProcesses = new Map<number, TrackedAgyProcess>()

let reaperTimer: ReturnType<typeof setInterval> | null = null

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException | undefined)?.code === 'EPERM'
  }
}

export function trackAgyProcess(entry: {
  pid: number
  idleKillMs?: number
  kill: () => void
  now?: number
  startReaper?: boolean
}): void {
  if (!Number.isInteger(entry.pid) || entry.pid <= 0) return
  const now = entry.now ?? Date.now()
  trackedAgyProcesses.set(entry.pid, {
    pid: entry.pid,
    startedAt: now,
    lastActivityAt: now,
    requestDone: false,
    idleKillMs: Math.max(0, entry.idleKillMs ?? 1_200_000),
    kill: entry.kill,
  })
  if (entry.startReaper !== false) ensureAgyReaper()
}

export function touchAgyProcess(pid: number | undefined, now = Date.now()): void {
  if (pid === undefined) return
  const item = trackedAgyProcesses.get(pid)
  if (item) item.lastActivityAt = now
}

export function markRequestDone(pid: number | undefined, now = Date.now()): void {
  if (pid === undefined) return
  const item = trackedAgyProcesses.get(pid)
  if (item) {
    item.requestDone = true
    item.lastActivityAt = now
  }
}

export function untrackAgyProcess(pid: number | undefined): void {
  if (pid === undefined) return
  trackedAgyProcesses.delete(pid)
}

export function sweepTrackedAgyProcesses(
  now = Date.now(),
  opts?: {
    doneGraceMs?: number
    alive?: (pid: number) => boolean
  },
): number {
  const doneGraceMs = Math.max(0, opts?.doneGraceMs ?? DEFAULT_REQUEST_DONE_GRACE_MS)
  const alive = opts?.alive ?? isPidAlive
  let killed = 0
  for (const [pid, item] of [...trackedAgyProcesses.entries()]) {
    if (!alive(pid)) {
      trackedAgyProcesses.delete(pid)
      continue
    }
    const idleForMs = now - item.lastActivityAt
    const shouldReapDone = item.requestDone && idleForMs > doneGraceMs
    const shouldReapIdle = item.idleKillMs > 0 && idleForMs > item.idleKillMs
    if (!shouldReapDone && !shouldReapIdle) continue
    trackedAgyProcesses.delete(pid)
    try {
      item.kill()
      killed++
    } catch {
      // already terminated
    }
  }
  return killed
}

export function ensureAgyReaper(intervalMs = DEFAULT_AGY_REAPER_INTERVAL_MS): void {
  if (reaperTimer !== null) return
  reaperTimer = setInterval(() => {
    sweepTrackedAgyProcesses()
  }, Math.max(1_000, intervalMs))
  reaperTimer.unref?.()
}

export function stopAgyReaper(): void {
  if (reaperTimer === null) return
  clearInterval(reaperTimer)
  reaperTimer = null
}
