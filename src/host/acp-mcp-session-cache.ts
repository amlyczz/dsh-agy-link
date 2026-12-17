/**
 * [INPUT]: Confirmed ACP session lifecycle and the exact bridge descriptor namespace.
 * [OUTPUT]: Per-session cache cleanup after confirmed close or process exit.
 * [POS]: Host-side AGY descriptor cache ownership.
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import type { EventEmitter } from 'node:events'
import { invalidateToolStateCaches } from './mcp-registry.ts'

type Cache = { file: string; server: string }

export class AcpMcpSessionCaches {
  private readonly sessions = new WeakMap<EventEmitter, Map<string, Cache>>()
  private readonly owners = new Map<string, number>()

  /** Hold a descriptor cache open across an in-flight `openSession` so a closing sibling cannot prune it mid-open. */
  hold(file: string, server: string): () => void {
    const cache = { file, server }
    const key = JSON.stringify(cache)
    this.owners.set(key, (this.owners.get(key) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      this.release(cache)
    }
  }

  track(proc: EventEmitter, sid: string, file: string, server: string): void {
    let sessions = this.sessions.get(proc)
    if (!sessions) {
      const owned = new Map<string, Cache>()
      this.sessions.set(proc, owned)
      proc.on('session-closed', (closed: string) => {
        const cache = owned.get(closed)
        if (cache && owned.delete(closed)) this.release(cache)
      })
      proc.once('exit', () => {
        for (const cache of owned.values()) this.release(cache)
        owned.clear()
      })
      sessions = owned
    }
    if (sessions.has(sid)) return
    const cache = { file, server }
    sessions.set(sid, cache)
    const key = JSON.stringify(cache)
    this.owners.set(key, (this.owners.get(key) ?? 0) + 1)
  }

  private release(cache: Cache): void {
    const key = JSON.stringify(cache)
    const owners = this.owners.get(key) ?? 0
    if (owners > 1) {
      this.owners.set(key, owners - 1)
      return
    }
    this.owners.delete(key)
    invalidateToolStateCaches(cache.file, [cache.server])
  }
}
