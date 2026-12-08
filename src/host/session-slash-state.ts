// Per-session ephemeral state backing `/amodel` (one-shot model override)
// and `/aadddir` (session-scoped extra readable/writable directories).

const ONE_SHOT_MODEL_TTL_MS = 5 * 60_000

export interface OneShotModelGuard {
  arm: (sessionId: string, modelId: string) => void
  consume: (sessionId: string) => string | null
  clear: (sessionId: string) => void
}

/** Tracks one-shot `/amodel` overrides per session without changing the session default. */
export function createOneShotModelGuard(now: () => number = Date.now): OneShotModelGuard {
  const armed = new Map<string, { modelId: string; ts: number }>()
  return {
    arm: (sessionId: string, modelId: string): void => {
      if (sessionId !== '' && modelId !== '') armed.set(sessionId, { modelId, ts: now() })
    },
    consume: (sessionId: string): string | null => {
      const rec = armed.get(sessionId)
      if (rec === undefined) return null
      armed.delete(sessionId)
      return now() - rec.ts <= ONE_SHOT_MODEL_TTL_MS ? rec.modelId : null
    },
    clear: (sessionId: string): void => {
      if (sessionId !== '') armed.delete(sessionId)
    },
  }
}

export interface SessionExtraDirsStore {
  add: (sessionId: string, dir: string) => void
  remove: (sessionId: string, dir: string) => boolean
  clear: (sessionId: string) => void
  list: (sessionId: string) => string[]
}

/** Holds temporary `--add-dir` paths attached to individual DSH sessions. */
export function createSessionExtraDirsStore(): SessionExtraDirsStore {
  const map = new Map<string, Set<string>>()
  return {
    add: (sessionId: string, dir: string): void => {
      if (!sessionId || !dir) return
      let set = map.get(sessionId)
      if (!set) {
        set = new Set<string>()
        map.set(sessionId, set)
      }
      set.add(dir)
    },
    remove: (sessionId: string, dir: string): boolean => {
      const set = map.get(sessionId)
      if (!set) return false
      const removed = set.delete(dir)
      if (set.size === 0) map.delete(sessionId)
      return removed
    },
    clear: (sessionId: string): void => {
      map.delete(sessionId)
    },
    list: (sessionId: string): string[] => {
      const set = map.get(sessionId)
      return set ? Array.from(set) : []
    },
  }
}
