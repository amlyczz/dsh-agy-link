// Durable atomic persistence for DSH sessionId -> Gemini App thread bindings.
// Stores ONLY non-secret routing metadata (`accountId`, `threadTitle`,
// `firstUserHint`, message/surface watermarks, `interrupted` flag) so restarting
// DSH preserves seamless follow-up continuity across turns.

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomicSync } from '../../common/atomic-write.ts'
import type { SessionThreadState } from '../../common/gemini-app-session-prompt.ts'

const MAX_PERSISTED_THREADS = 200
const THREAD_TTL_MS = 30 * 24 * 60 * 60_000

interface PersistedThreadsFile {
  version: 1
  threads: Record<string, SessionThreadState>
}

export class GeminiAppSessionThreadStore {
  readonly filePath: string

  constructor(baseDir: string) {
    this.filePath = join(baseDir, 'session-threads.json')
  }

  load(now = Date.now()): Map<string, SessionThreadState> {
    const out = new Map<string, SessionThreadState>()
    if (!existsSync(this.filePath)) return out
    let raw = ''
    try {
      raw = readFileSync(this.filePath, 'utf8')
    } catch {
      return out
    }
    try {
      const parsed = JSON.parse(raw) as Partial<PersistedThreadsFile>
      if (!parsed || typeof parsed !== 'object' || !parsed.threads || typeof parsed.threads !== 'object') {
        return out
      }
      for (const [sid, entry] of Object.entries(parsed.threads)) {
        if (!sid || !entry || typeof entry !== 'object') continue
        if (typeof entry.accountId !== 'string' || !entry.accountId) continue
        if (typeof entry.syncedMessageCount !== 'number' || entry.syncedMessageCount <= 0) continue
        const updatedAt = typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) ? entry.updatedAt : now
        if (now - updatedAt > THREAD_TTL_MS) continue
        out.set(sid, {
          accountId: entry.accountId,
          ...(typeof entry.threadTitle === 'string' && entry.threadTitle ? { threadTitle: entry.threadTitle } : {}),
          ...(typeof entry.firstUserHint === 'string' && entry.firstUserHint ? { firstUserHint: entry.firstUserHint } : {}),
          syncedMessageCount: entry.syncedMessageCount,
          ...(typeof entry.lastSurfaceChars === 'number' ? { lastSurfaceChars: entry.lastSurfaceChars } : {}),
          ...(entry.interrupted === true ? { interrupted: true } : {}),
          updatedAt,
        })
      }
    } catch {
      return out
    }
    return out
  }

  save(threads: ReadonlyMap<string, SessionThreadState>, now = Date.now()): void {
    const entries = [...threads.entries()]
      .filter(([, v]) => now - v.updatedAt <= THREAD_TTL_MS)
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      .slice(0, MAX_PERSISTED_THREADS)
    const obj: Record<string, SessionThreadState> = {}
    for (const [k, v] of entries) obj[k] = v
    const parent = this.filePath.replace(/[\\/][^\\/]+$/, '')
    if (parent) mkdirSync(parent, { recursive: true })
    const payload: PersistedThreadsFile = { version: 1, threads: obj }
    writeFileAtomicSync(this.filePath, `${JSON.stringify(payload, null, 2)}\n`, 0o600)
  }
}
