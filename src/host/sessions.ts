// Session binding store (spec ADR-4): DSH session id -> agy conversation.
// Atomic tmp+rename writes with dirty-key merge, cross-process advisory file
// locking, per-key monotonic version tracking, and a synchronous non-awaiting
// commit critical section keep concurrent writers and sync flushes safe.
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { PersistRetry } from '../common/persist-retry.ts'
import { dirname } from 'node:path'
import { writeFileAtomicSync, writeTempFileAsync } from '../common/atomic-write.ts'
import {
  renameWithRetrySync,
  safeUnlinkAsync,
  withStoreLockAsync,
  withStoreLockSync,
} from '../common/file-lock.ts'
import { SENT_IMAGE_IDS_MAX } from '../common/media-types.ts'
import { baseSessionKey, type SessionBinding } from '../common/session-binding.ts'
export { SENT_IMAGE_IDS_MAX, type SessionBinding }
export { baseSessionKey }

import {
  buildConversationIndex,
  findConflictingOwner,
  isEnoent,
  isSupersededByCollision,
  warnCollision,
  type ConversationIndex,
} from './sessions-collision.ts'

export interface SessionStoreOptions {
  /** Debounce window for async persistence (0 = immediate synchronous writes). */
  debounceMs?: number
  /** Upper bound before a continuous burst of dirty updates flushes anyway. */
  maxWaitMs?: number
}

interface DirtyEntrySnapshot {
  binding: SessionBinding
  version: number
}

interface StoreSnapshot {
  epoch: number
  dirty: Map<string, DirtyEntrySnapshot>
  removed: Map<string, { version: number; baseline: SessionBinding | undefined }>
}

export class SessionStore {
  private data: Record<string, SessionBinding> = {}
  /** Keys written by THIS process since the last committed persist. */
  private readonly dirty = new Set<string>()
  /** Keys deleted by THIS process since the last committed persist. */
  private readonly removed = new Set<string>()
  private readonly baseline = new Map<string, SessionBinding | undefined>()
  private readonly retry = new PersistRetry()
  /** Monotonic per-key mutation version (prevents same-object ref aliasing bugs). */
  private readonly keyVersions = new Map<string, number>()
  private nextKeyVersion = 1
  private lastMtimeMs = 0
  private conversationIndex: ConversationIndex | null = null
  private readonly debounceMs: number
  private readonly maxWaitMs: number
  private writeChain: Promise<void> = Promise.resolve()
  private writeEpoch = 0
  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  private maxWaitTimer: ReturnType<typeof setTimeout> | null = null
  private exitHookBound = false
  private readonly onBeforeExit = (): void => { void this.flush() }
  private readonly onProcessExit = (): void => { this.flushSync() }

  constructor(private readonly file: string, opts?: SessionStoreOptions) {
    this.debounceMs = opts?.debounceMs ?? 0
    this.maxWaitMs = opts?.maxWaitMs ?? 1000
    this.load()
  }

  private bumpKey(key: string): void {
    this.keyVersions.set(key, this.nextKeyVersion++)
  }

  private rememberOriginal(key: string): void {
    if (!this.baseline.has(key)) this.baseline.set(key, structuredClone(this.data[key]))
  }

  private invalidateConversationIndex(): void {
    this.conversationIndex = null
  }

  private conversationIndexForData(): ConversationIndex {
    if (this.conversationIndex === null) {
      this.conversationIndex = buildConversationIndex(this.data)
    }
    return this.conversationIndex
  }

  private readParsed(target: string): Record<string, SessionBinding> | null {
    try {
      if (!existsSync(target)) return null
      const v = JSON.parse(readFileSync(target, 'utf8'))
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        return v as Record<string, SessionBinding>
      }
    } catch {
      // corrupt/unreadable JSON on load: caller checks .last-good backup
    }
    return null
  }

  private updateStatMtime(): void {
    try {
      this.lastMtimeMs = statSync(this.file).mtimeMs
    } catch {
      this.lastMtimeMs = 0
    }
  }

  private load(): void {
    const primary = this.readParsed(this.file)
    if (primary !== null) {
      this.data = primary
      this.invalidateConversationIndex()
      this.updateStatMtime()
      return
    }
    const backup = this.readParsed(this.file + '.last-good')
    if (backup !== null) {
      this.data = backup
      this.invalidateConversationIndex()
    }
    this.updateStatMtime()
  }

  private reloadIfChanged(): void {
    try {
      const mtime = statSync(this.file).mtimeMs
      if (mtime === this.lastMtimeMs) return
      const onDisk = this.readParsed(this.file)
      this.lastMtimeMs = mtime
      if (!onDisk) return
      const next: Record<string, SessionBinding> = {}
      const onDiskIndex = buildConversationIndex(onDisk)
      for (const [k, diskVal] of Object.entries(onDisk)) {
        if (this.removed.has(k) || this.dirty.has(k)) continue
        const owner = isSupersededByCollision(onDiskIndex, onDisk, k, diskVal)
        if (owner !== undefined) {
          warnCollision(`ignoring superseded collided binding on reload: ${k} (${diskVal?.conversationId}); newer owner is ${owner}`)
          continue
        }
        next[k] = diskVal
      }
      for (const k of this.dirty) {
        const b = this.data[k]
        if (b !== undefined) next[k] = b
      }
      this.data = next
      this.invalidateConversationIndex()
    } catch {
      // best effort stat/reload when file does not exist yet
    }
  }

  get(key: string): SessionBinding | undefined {
    this.reloadIfChanged()
    const binding = this.data[key]
    if (binding === undefined) return undefined
    const owner = isSupersededByCollision(this.conversationIndexForData(), this.data, key, binding)
    if (owner !== undefined) {
      warnCollision(`refusing collided binding for ${key} (${binding.conversationId}); newer owner is ${owner}`)
      return undefined
    }
    return binding
  }

  set(key: string, b: SessionBinding): void {
    this.reloadIfChanged()
    const conflict = findConflictingOwner(this.conversationIndexForData(), this.data, key, b.conversationId)
    if (conflict !== undefined) {
      warnCollision(`refusing to bind ${key} to ${b.conversationId}: already owned by ${conflict}`)
      return
    }
    this.rememberOriginal(key)
    this.data[key] = structuredClone(b)
    this.dirty.add(key)
    this.removed.delete(key)
    this.bumpKey(key)
    this.invalidateConversationIndex()
    this.requestPersist()
  }

  delete(key: string): void {
    this.rememberOriginal(key)
    delete this.data[key]
    this.dirty.delete(key)
    this.removed.add(key)
    this.bumpKey(key)
    this.writeEpoch++
    this.invalidateConversationIndex()
    this.requestPersist()
  }

  clear(): void {
    this.reloadIfChanged()
    for (const key of Object.keys(this.data)) {
      this.rememberOriginal(key)
      this.removed.add(key)
      this.bumpKey(key)
    }
    this.data = {}
    this.dirty.clear()
    this.writeEpoch++
    this.invalidateConversationIndex()
    this.requestPersist()
  }

  all(): Readonly<Record<string, SessionBinding>> {
    this.reloadIfChanged()
    const visible: Record<string, SessionBinding> = {}
    const index = this.conversationIndexForData()
    for (const [key, binding] of Object.entries(this.data)) {
      const owner = isSupersededByCollision(index, this.data, key, binding)
      if (owner !== undefined) {
        warnCollision(`refusing collided binding for ${key} (${binding.conversationId}); newer owner is ${owner}`)
        continue
      }
      visible[key] = binding
    }
    return visible
  }

  pruneStaleBindings(
    cutoffMs = Date.now() - 30 * 86_400_000,
    maxEntries = 2_000,
  ): number {
    this.reloadIfChanged()
    let pruned = 0
    for (const [key, b] of Object.entries(this.data)) {
      if ((b?.updatedAt ?? 0) < cutoffMs) {
        this.rememberOriginal(key)
        delete this.data[key]
        this.dirty.delete(key)
        this.removed.add(key)
        this.bumpKey(key)
        pruned++
      }
    }
    const entries = Object.entries(this.data)
    if (entries.length > maxEntries) {
      entries.sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0))
      for (let i = maxEntries; i < entries.length; i++) {
        const key = entries[i]![0]
        this.rememberOriginal(key)
        delete this.data[key]
        this.dirty.delete(key)
        this.removed.add(key)
        this.bumpKey(key)
        pruned++
      }
    }
    if (pruned > 0) {
      this.writeEpoch++
      this.invalidateConversationIndex()
      this.requestPersist()
    }
    return pruned
  }

  cleanupStaleAccounts(validAccountIds: Set<string>): void {
    this.reloadIfChanged()
    let changed = false
    for (const key of Object.keys(this.data)) {
      const colon = key.lastIndexOf(':')
      if (colon >= 0) {
        const accId = key.slice(colon + 1)
        if (/^acc_[A-Za-z0-9_]+$/.test(accId) && !validAccountIds.has(accId)) {
          this.rememberOriginal(key)
          delete this.data[key]
          this.dirty.delete(key)
          this.removed.add(key)
          this.bumpKey(key)
          changed = true
        }
      }
    }
    if (changed) {
      this.writeEpoch++
      this.invalidateConversationIndex()
      this.requestPersist()
    }
  }

  private bindExitHooks(): void {
    if (this.exitHookBound || typeof process === 'undefined') return
    this.exitHookBound = true
    process.once('beforeExit', this.onBeforeExit)
    process.once('exit', this.onProcessExit)
  }

  private unbindExitHooks(): void {
    if (!this.exitHookBound || typeof process === 'undefined') return
    this.exitHookBound = false
    process.removeListener('beforeExit', this.onBeforeExit)
    process.removeListener('exit', this.onProcessExit)
  }

  private clearTimers(): void {
    if (this.debounceTimer !== null) { clearTimeout(this.debounceTimer); this.debounceTimer = null }
    if (this.maxWaitTimer !== null) { clearTimeout(this.maxWaitTimer); this.maxWaitTimer = null }
  }

  private captureSnapshot(): StoreSnapshot {
    const dirty = new Map<string, DirtyEntrySnapshot>()
    for (const key of this.dirty) {
      const b = this.data[key]
      if (b !== undefined) dirty.set(key, { binding: structuredClone(b), version: this.keyVersions.get(key) ?? 0 })
    }
    const removed: StoreSnapshot['removed'] = new Map()
    for (const key of this.removed) removed.set(key, { version: this.keyVersions.get(key) ?? 0, baseline: this.baseline.get(key) })
    return { epoch: this.writeEpoch, dirty, removed }
  }

  private mergeIntoDiskMap(
    merged: Record<string, SessionBinding>,
    dirtySnapshot: ReadonlyMap<string, DirtyEntrySnapshot>,
    removedSnapshot: StoreSnapshot['removed'],
  ): void {
    for (const [key, entry] of removedSnapshot) {
      const normalizedBaseline = entry.baseline === undefined ? undefined : JSON.parse(JSON.stringify(entry.baseline))
      if (isDeepStrictEqual(merged[key], normalizedBaseline)) delete merged[key]
    }
    let index = buildConversationIndex(merged)
    for (const [key, entry] of dirtySnapshot) {
      const b = entry.binding
      const conflict = findConflictingOwner(index, merged, key, b.conversationId)
      if (conflict !== undefined) {
        warnCollision(`refusing to persist ${key} -> ${b.conversationId}: already owned by ${conflict}`)
        continue
      }
      const existing = merged[key]
      if (!existing || (b.updatedAt ?? 0) >= (existing.updatedAt ?? 0)) {
        const hadKey = Object.prototype.hasOwnProperty.call(merged, key)
        const previousConversationId = existing?.conversationId
        merged[key] = b
        if (!hadKey) {
          if (b.conversationId) {
            const bucket = index.get(b.conversationId)
            if (bucket === undefined) index.set(b.conversationId, [key])
            else bucket.push(key)
          }
        } else if (previousConversationId !== b.conversationId) {
          index = buildConversationIndex(merged)
        }
      }
    }
  }

  private applyPostCommit(merged: Record<string, SessionBinding>, snap: StoreSnapshot): void {
    this.retry.reset()
    this.updateStatMtime()
    for (const [key, entry] of snap.dirty) {
      if ((this.keyVersions.get(key) ?? 0) === entry.version) {
        this.dirty.delete(key)
        this.baseline.delete(key)
      } else if (merged[key] === entry.binding) this.baseline.set(key, structuredClone(entry.binding))
    }
    for (const [key, entry] of snap.removed) {
      if ((this.keyVersions.get(key) ?? 0) === entry.version) {
        this.removed.delete(key)
        this.baseline.delete(key)
      }
    }
    for (const key of this.dirty) {
      const b = this.data[key]
      if (b !== undefined) merged[key] = b
    }
    for (const key of this.removed) delete merged[key]
    this.data = merged
    this.invalidateConversationIndex()
  }

  private requestPersist(): void {
    this.retry.reset()
    if (this.debounceMs <= 0) {
      this.persist()
      return
    }
    this.bindExitHooks()
    if (this.debounceTimer !== null) clearTimeout(this.debounceTimer)
    this.debounceTimer = setTimeout(() => { void this.flush() }, this.debounceMs)
    this.debounceTimer.unref?.()
    if (this.maxWaitTimer === null && this.maxWaitMs > 0) {
      this.maxWaitTimer = setTimeout(() => { void this.flush() }, this.maxWaitMs)
      this.maxWaitTimer.unref?.()
    }
  }

  /** Await any pending debounced async writes. */
  async flush(): Promise<void> {
    this.clearTimers()
    if (this.dirty.size > 0 || this.removed.size > 0) {
      await this.persistAsync()
    } else {
      await this.writeChain
    }
    if (this.dirty.size === 0 && this.removed.size === 0) {
      this.unbindExitHooks()
    }
  }

  /** Synchronously flush any pending writes (for process `exit` / `dispose`). */
  flushSync(): void {
    this.clearTimers()
    this.unbindExitHooks()
    if (this.dirty.size > 0 || this.removed.size > 0) {
      this.persist()
    } else {
      // Still invalidate any stale async prepare still finishing.
      this.writeEpoch++
    }
  }

  dispose(): void {
    this.flushSync()
    this.retry.reset()
    this.unbindExitHooks()
  }

  private retryDirty(): void {
    if (!this.dirty.size && !this.removed.size) return
    this.bindExitHooks()
    this.retry.schedule(() => this.flush())
  }

  private persistAsync(): Promise<void> {
    // Capture epoch and deep-cloned versioned snapshot SYNCHRONOUSLY before queueing.
    const snap = this.captureSnapshot()
    if (snap.dirty.size === 0 && snap.removed.size === 0) return this.writeChain
    const run = async (): Promise<void> => {
      if (snap.epoch !== this.writeEpoch) return
      let committed = false
      try {
        await withStoreLockAsync(this.file, async (beginCommit) => {
          let mainTmp: string | null = null
          let backupTmp: string | null = null
          let mainRenamed = false
          let backupRenamed = false
          try {
            if (snap.epoch !== this.writeEpoch) return
            let merged: Record<string, SessionBinding> = {}
            let raw: string | null = null
            try {
              raw = await readFile(this.file, 'utf8')
            } catch (err) {
              if (!isEnoent(err)) {
                console.error('[dsh-agy-link] sessions read failed (aborting persist to protect file): ' + String(err))
                return
              }
            }
            if (raw !== null) {
              try {
                const onDisk = JSON.parse(raw)
                if (!onDisk || typeof onDisk !== 'object' || Array.isArray(onDisk)) {
                  console.error('[dsh-agy-link] sessions file is not a JSON object (aborting persist)')
                  return
                }
                merged = onDisk as Record<string, SessionBinding>
              } catch (err) {
                console.error('[dsh-agy-link] sessions JSON corrupt (aborting persist to protect file): ' + String(err))
                return
              }
            }
            if (snap.epoch !== this.writeEpoch) return
            this.mergeIntoDiskMap(merged, snap.dirty, snap.removed)
            const body = JSON.stringify(merged, null, 2)
            mainTmp = await writeTempFileAsync(this.file, body)
            backupTmp = await writeTempFileAsync(this.file + '.last-good', body)

            // Synchronous non-awaiting commit critical section:
            if (snap.epoch !== this.writeEpoch || !beginCommit()) return
            renameWithRetrySync(mainTmp, this.file)
            mainRenamed = true
            try {
              renameWithRetrySync(backupTmp, this.file + '.last-good')
              backupRenamed = true
            } catch (err) {
              console.error('[dsh-agy-link] sessions backup rename failed: ' + String(err))
            }
            this.applyPostCommit(merged, snap)
            committed = true
          } finally {
            if (mainTmp !== null && !mainRenamed) await safeUnlinkAsync(mainTmp)
            if (backupTmp !== null && !backupRenamed) await safeUnlinkAsync(backupTmp)
          }
        })
      } catch (err) {
        console.error('[dsh-agy-link] sessions persist failed: ' + String(err))
      }
      if (!committed && snap.epoch === this.writeEpoch) this.retryDirty()
    }
    const next = this.writeChain.then(run, run)
    this.writeChain = next
    return next
  }

  private persist(): void {
    // Bump epoch FIRST so any in-flight async prepare aborts before renaming.
    this.writeEpoch++
    this.clearTimers()
    this.unbindExitHooks()
    const snap = this.captureSnapshot()
    if (snap.dirty.size === 0 && snap.removed.size === 0) return
    const commit = (): void => {
      mkdirSync(dirname(this.file), { recursive: true })
      let merged: Record<string, SessionBinding> = {}
      if (snap.dirty.size > 0 || snap.removed.size > 0) {
        let raw: string | null = null
        try {
          raw = readFileSync(this.file, 'utf8')
        } catch (err) {
          if (!isEnoent(err)) {
            console.error('[dsh-agy-link] sessions read failed (aborting persist to protect file): ' + String(err))
            return
          }
        }
        if (raw !== null) {
          try {
            const onDisk = JSON.parse(raw)
            if (!onDisk || typeof onDisk !== 'object' || Array.isArray(onDisk)) {
              console.error('[dsh-agy-link] sessions file is not a JSON object (aborting persist)')
              return
            }
            merged = onDisk as Record<string, SessionBinding>
          } catch (err) {
            console.error('[dsh-agy-link] sessions JSON corrupt (aborting persist to protect file): ' + String(err))
            return
          }
        }
      }
      this.mergeIntoDiskMap(merged, snap.dirty, snap.removed)
      const body = JSON.stringify(merged, null, 2)
      writeFileAtomicSync(this.file, body)
      try {
        writeFileAtomicSync(this.file + '.last-good', body)
      } catch (err) {
        console.error('[dsh-agy-link] sessions backup write failed: ' + String(err))
      }
      this.applyPostCommit(merged, snap)
    }
    try {
      withStoreLockSync(this.file, commit)
    } catch (err) {
      console.error('[dsh-agy-link] sessions persist failed: ' + String(err))
    }
    this.retryDirty()
  }
}
