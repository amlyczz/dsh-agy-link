// Durable persistence for the multi-account pool: load (with JSON validation,
// legacy-record normalization and last-good recovery) and persist (atomic write
// plus a cross-process 3-way merge of accounts and scalar state under a shared
// advisory file lock).
//
// Invariants:
// - `writeEpoch` is bumped synchronously on every sync persist and captured
//   synchronously before any `await` in `persistAsync()`.
// - Final `epoch === writeEpoch` check + `renameWithRetrySync` (main + backup)
//   + snapshot update run inside a single synchronous non-awaiting section.
// - `pendingSource` is never cleared until commit succeeds for `pendingVersion`.
// - Non-ENOENT read/parse errors abort persist rather than overwriting disk.
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { PersistRetry } from '../../common/persist-retry.ts'
import {
  renameWithRetrySync,
  safeUnlinkAsync,
  withStoreLockAsync,
  withStoreLockSync,
} from '../../common/file-lock.ts'
import {
  defaultPoolData,
  type AccountPoolData,
  type ManagedAccount,
  type ModelFamily,
} from '../../common/pool-types.ts'
import { writeJsonAtomic, writeJsonTempAsync } from './paths.ts'
import { mergePoolDataWithDisk, stripLegacyFamilyState } from './store-merge.ts'

export interface PoolStoreLoadResult {
  data: AccountPoolData
  recoveredFromLastGood: boolean
  firstRun: boolean
}

export interface PoolStoreScheduleOptions {
  debounceMs?: number
  maxWaitMs?: number
}

interface PendingSource {
  getData: () => AccountPoolData
  applyMerged: (m: AccountPoolData) => void
  onFlushed?: () => void
}

const DEFAULT_DEBOUNCE_MS = 300
const DEFAULT_MAX_WAIT_MS = 1000

function isEnoent(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === 'ENOENT'
}

export class PoolStore {
  private readonly baseDir: string
  private readonly file: string
  private readonly knownIds = new Set<string>()
  private persistedJson = ''
  private persistedData: AccountPoolData | null = null
  private persistedMtimeMs = 0
  private writeChain: Promise<void> = Promise.resolve()
  private writeEpoch = 0
  private pendingVersion = 0
  private committedVersion = 0
  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  private maxWaitTimer: ReturnType<typeof setTimeout> | null = null
  private pendingSource: PendingSource | null = null
  private readonly retry = new PersistRetry()
  private exitHookBound = false
  private readonly onBeforeExit = (): void => { void this.flush() }
  private readonly onProcessExit = (): void => { this.flushSync() }

  constructor(baseDir: string) {
    this.baseDir = baseDir
    this.file = join(baseDir, 'pool.json')
  }

  markKnown(id: string): void {
    this.knownIds.add(id)
  }

  snapshot(data: AccountPoolData): void {
    const serialized = JSON.stringify(data)
    this.recordCommitted(data, serialized)
  }

  private updateMtime(): void {
    try {
      this.persistedMtimeMs = statSync(this.file).mtimeMs
    } catch {
      this.persistedMtimeMs = 0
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
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    if (this.maxWaitTimer !== null) {
      clearTimeout(this.maxWaitTimer)
      this.maxWaitTimer = null
    }
  }

  private recordCommitted(merged: AccountPoolData, serialized: string): void {
    this.knownIds.clear()
    for (const acc of merged.accounts) this.knownIds.add(acc.id)
    this.persistedJson = serialized
    this.persistedData = JSON.parse(serialized) as AccountPoolData
    this.updateMtime()
  }

  load(): PoolStoreLoadResult {
    const primary = this.readPoolFile(this.file)
    if (primary) {
      this.snapshot(primary)
      return { data: primary, recoveredFromLastGood: false, firstRun: false }
    }
    const lastGood = this.readPoolFile(this.file + '.last-good')
    if (existsSync(this.file)) {
      // Quarantine (not just copy) a torn pool.json once we have a last-good
      // snapshot: persistNow refuses to write over corrupt JSON, so leaving the
      // torn file in place would block all future recovery writes (#458 follow-up).
      const corruptCopy = this.file + '.corrupt-' + Date.now()
      try {
        if (lastGood) renameWithRetrySync(this.file, corruptCopy)
        else copyFileSync(this.file, corruptCopy)
      } catch {
        // best effort forensic copy
      }
    }
    if (lastGood) return { data: lastGood, recoveredFromLastGood: true, firstRun: false }
    const firstRun = !existsSync(this.file) && !existsSync(this.file + '.last-good')
    return { data: defaultPoolData(), recoveredFromLastGood: false, firstRun }
  }

  private readPoolFile(file: string): AccountPoolData | null {
    try {
      if (existsSync(file)) {
        const raw = readFileSync(file, 'utf8')
        const parsed = JSON.parse(raw) as AccountPoolData
        if (parsed && Array.isArray(parsed.accounts)) {
          parsed.accounts = parsed.accounts.filter((acc) => acc && typeof acc === 'object' && (acc as { type?: string }).type !== 'gemini-web')
          const liveIds = new Set(parsed.accounts.map((a) => a.id))
          if (parsed.lastActiveAccountId && !liveIds.has(parsed.lastActiveAccountId)) parsed.lastActiveAccountId = undefined
          if (parsed.primaryAccountId && !liveIds.has(parsed.primaryAccountId)) parsed.primaryAccountId = undefined
          if (parsed.activeCreditsAccountId && !liveIds.has(parsed.activeCreditsAccountId)) parsed.activeCreditsAccountId = undefined
          stripLegacyFamilyState(parsed)
          if (parsed.activeAccountIds) {
            for (const [fam, id] of Object.entries(parsed.activeAccountIds)) {
              if (!id || !liveIds.has(id)) delete parsed.activeAccountIds[fam as ModelFamily]
            }
          }
          for (const acc of parsed.accounts) {
            if (!acc || typeof acc !== 'object') continue
            if (acc.cooldowns === undefined || acc.cooldowns === null) acc.cooldowns = {}
            if (acc.quotas === undefined || acc.quotas === null) acc.quotas = {}
            if (acc.enabled === undefined) acc.enabled = true
            if (
              acc.quotaGateClearedAt !== undefined
              && (typeof acc.quotaGateClearedAt !== 'object' || acc.quotaGateClearedAt === null)
            ) {
              acc.quotaGateClearedAt = undefined
            }
            for (const [fam, cd] of Object.entries(acc.cooldowns)) {
              if (cd && cd.reason === 'agy run aborted by caller') {
                delete acc.cooldowns[fam as ModelFamily]
              }
            }
          }
          return {
            ...defaultPoolData(),
            ...parsed,
            mode: 'sequential',
          }
        }
      }
    } catch {
      // unparsable: caller decides whether last-good backup exists
    }
    return null
  }

  /** Synchronously write `data` to pool.json with 3-way merge under lock. */
  persist(data: AccountPoolData): AccountPoolData {
    this.retry.reset()
    const result = this.persistNow(data)
    if (result) return result
    this.pendingVersion++
    const pending = this.pendingSource
    this.pendingSource = pending && pending.getData() === data ? pending : {
      getData: () => data,
      applyMerged: (merged) => {
        for (const key of Object.keys(data) as (keyof AccountPoolData)[]) if (!(key in merged)) delete data[key]
        Object.assign(data, merged)
      },
    }
    this.retryPending()
    return data
  }

  private retryPending(): void {
    if (!this.pendingSource || this.committedVersion >= this.pendingVersion) return
    this.bindExitHooks()
    this.retry.schedule(() => this.flush())
  }

  private persistNow(data: AccountPoolData): AccountPoolData | null {
    this.writeEpoch++
    this.clearTimers()
    const run = (): AccountPoolData | null => {
      const serialized = JSON.stringify(data)
      let merged: AccountPoolData = data
      let raw: string | null = null
      try {
        raw = readFileSync(this.file, 'utf8')
      } catch (err) {
        if (!isEnoent(err)) {
          console.error('[dsh-agy-link] pool read failed (aborting persist to protect file): ' + String(err))
          return null
        }
      }
      if (raw !== null) {
        try {
          const onDisk = JSON.parse(raw) as AccountPoolData
          if (!Array.isArray(onDisk?.accounts)) throw new Error('invalid pool accounts')
          merged = mergePoolDataWithDisk(data, onDisk, this.persistedData, this.knownIds)
        } catch (err) {
          console.error('[dsh-agy-link] pool JSON corrupt (aborting persist to protect file): ' + String(err))
          return null
        }
      }
      mkdirSync(dirname(this.file), { recursive: true })
      if (raw !== null && serialized === this.persistedJson && merged === data) {
        this.committedVersion = this.pendingVersion
        this.pendingSource = null
        this.unbindExitHooks()
        return merged
      }
      const compact = merged === data ? serialized : JSON.stringify(merged)
      const body = JSON.stringify(merged, null, 2)
      writeJsonAtomic(this.file, body, { prevalidated: true })
      this.recordCommitted(merged, compact)
      this.committedVersion = this.pendingVersion
      this.pendingSource = null
      this.unbindExitHooks()
      try {
        writeJsonAtomic(this.file + '.last-good', body, { prevalidated: true })
      } catch (err) {
        console.error('[dsh-agy-link] pool backup write failed: ' + String(err))
      }
      return merged
    }
    try {
      return withStoreLockSync(this.file, run)
    } catch (e) {
      console.error('[dsh-agy-link] pool persist failed: ' + String(e))
      return null
    }
  }

  /** Asynchronously write `data` to pool.json with non-awaiting commit section. */
  persistAsync(
    data: AccountPoolData,
    commitGuard?: { targetVersion: number; pending: { applyMerged: (merged: AccountPoolData) => void; onFlushed?: () => void } },
  ): Promise<{ committed: boolean; stale?: boolean; data: AccountPoolData }> {
    const capturedEpoch = this.writeEpoch
    const capturedData = structuredClone(data)
    let outcome: { committed: boolean; stale?: boolean; data: AccountPoolData } = { committed: false, data }
    const run = async (): Promise<void> => {
      if (capturedEpoch !== this.writeEpoch) return
      if (commitGuard && (commitGuard.targetVersion !== this.pendingVersion || commitGuard.targetVersion <= this.committedVersion)) {
        outcome = { committed: false, stale: true, data: capturedData }
        return
      }
      try {
        await withStoreLockAsync(this.file, async (beginCommit) => {
          let mainTmp: string | null = null
          let backupTmp: string | null = null
          let mainRenamed = false
          let backupRenamed = false
          try {
            if (capturedEpoch !== this.writeEpoch) return
            if (commitGuard && commitGuard.targetVersion !== this.pendingVersion) {
              outcome = { committed: false, stale: true, data: capturedData }
              return
            }
            const serialized = JSON.stringify(capturedData)
            let merged: AccountPoolData = capturedData
            let raw: string | null = null
            try {
              raw = await readFile(this.file, 'utf8')
            } catch (err) {
              if (!isEnoent(err)) {
                console.error('[dsh-agy-link] pool read failed (aborting persist to protect file): ' + String(err))
                return
              }
            }
            if (raw !== null) {
              try {
                const onDisk = JSON.parse(raw) as AccountPoolData
                if (!Array.isArray(onDisk?.accounts)) throw new Error('invalid pool accounts')
                merged = mergePoolDataWithDisk(capturedData, onDisk, this.persistedData, this.knownIds)
              } catch (err) {
                console.error('[dsh-agy-link] pool JSON corrupt (aborting persist to protect file): ' + String(err))
                return
              }
            }
            if (capturedEpoch !== this.writeEpoch) return
            if (commitGuard && commitGuard.targetVersion !== this.pendingVersion) {
              outcome = { committed: false, stale: true, data: capturedData }
              return
            }
            if (raw !== null && serialized === this.persistedJson && merged === capturedData) {
              if (!beginCommit()) return
              if (commitGuard) {
                this.committedVersion = commitGuard.targetVersion
                this.pendingSource = null
                this.unbindExitHooks()
                this.retry.reset()
                commitGuard.pending.applyMerged(merged)
                commitGuard.pending.onFlushed?.()
              }
              outcome = { committed: true, data: merged }
              return
            }
            const compact = merged === capturedData ? serialized : JSON.stringify(merged)
            const body = JSON.stringify(merged, null, 2)
            mainTmp = await writeJsonTempAsync(this.file, body, { prevalidated: true })
            backupTmp = await writeJsonTempAsync(this.file + '.last-good', body, { prevalidated: true })

            // Single synchronous non-awaiting commit critical section:
            if (capturedEpoch !== this.writeEpoch) return
            if (commitGuard && commitGuard.targetVersion !== this.pendingVersion) {
              outcome = { committed: false, stale: true, data: capturedData }
              return
            }
            if (!beginCommit()) return
            renameWithRetrySync(mainTmp, this.file)
            mainRenamed = true
            try {
              renameWithRetrySync(backupTmp, this.file + '.last-good')
              backupRenamed = true
            } catch (err) {
              console.error('[dsh-agy-link] pool backup rename failed: ' + String(err))
            }
            this.recordCommitted(merged, compact)
            if (commitGuard) {
              this.committedVersion = commitGuard.targetVersion
              this.pendingSource = null
              this.unbindExitHooks()
              this.retry.reset()
              commitGuard.pending.applyMerged(merged)
              commitGuard.pending.onFlushed?.()
            }
            outcome = { committed: true, data: merged }
          } finally {
            if (mainTmp !== null && !mainRenamed) await safeUnlinkAsync(mainTmp)
            if (backupTmp !== null && !backupRenamed) await safeUnlinkAsync(backupTmp)
          }
        })
      } catch (e) {
        console.error('[dsh-agy-link] pool persist failed: ' + String(e))
      }
    }
    const next = this.writeChain.then(run, run)
    this.writeChain = next
    return next.then(() => outcome)
  }

  /** Coalesce rapid updates with debounce + maxWait using async persistence. */
  schedulePersist(
    getData: () => AccountPoolData,
    applyMerged: (merged: AccountPoolData) => void,
    onFlushed?: () => void,
    opts?: PoolStoreScheduleOptions,
  ): void {
    const debounceMs = opts?.debounceMs ?? DEFAULT_DEBOUNCE_MS
    const maxWaitMs = opts?.maxWaitMs ?? DEFAULT_MAX_WAIT_MS
    this.retry.reset()
    this.pendingVersion++
    this.pendingSource = { getData, applyMerged, ...(onFlushed ? { onFlushed } : {}) }
    this.bindExitHooks()
    if (this.debounceTimer !== null) clearTimeout(this.debounceTimer)
    this.debounceTimer = setTimeout(() => { void this.flush() }, debounceMs)
    this.debounceTimer.unref?.()
    if (this.maxWaitTimer === null && maxWaitMs > 0) {
      this.maxWaitTimer = setTimeout(() => { void this.flush() }, maxWaitMs)
      this.maxWaitTimer.unref?.()
    }
  }

  /** Flush any pending write asynchronously; never overwrites newer in-memory state. */
  async flush(): Promise<void> {
    for (let attempt = 0; attempt < 5; attempt++) {
      this.clearTimers()
      const pending = this.pendingSource
      const targetVersion = this.pendingVersion
      if (!pending || this.committedVersion >= targetVersion) {
        await this.writeChain
        if (this.committedVersion >= this.pendingVersion) this.unbindExitHooks()
        return
      }
      const res = await this.persistAsync(pending.getData(), { targetVersion, pending })
      if (res.committed || !res.stale) {
        if (!res.committed) this.retryPending()
        if (this.committedVersion >= this.pendingVersion) {
          this.pendingSource = null
          this.unbindExitHooks()
        }
        return
      }
    }
    // Still superseded after bounded retries: guarantee a follow-up flush timer is armed.
    if (this.pendingSource && this.committedVersion < this.pendingVersion && this.debounceTimer === null) {
      this.bindExitHooks()
      this.debounceTimer = setTimeout(() => { void this.flush() }, DEFAULT_DEBOUNCE_MS)
      this.debounceTimer.unref?.()
    }
  }

  /** Synchronously flush any unconfirmed pending write (for `exit` / `dispose`). */
  flushSync(): void {
    this.clearTimers()
    this.unbindExitHooks()
    const pending = this.pendingSource
    if (!pending || this.committedVersion >= this.pendingVersion) {
      // Invalidate any stale async prepare even when nothing new is pending.
      this.writeEpoch++
      return
    }
    const merged = this.persistNow(pending.getData())
    if (!merged) { this.retryPending(); return }
    this.retry.reset()
    pending.applyMerged(merged)
    pending.onFlushed?.()
  }

  dispose(): void {
    this.flushSync()
    this.retry.reset()
    this.unbindExitHooks()
  }

  bootstrapDefaultAccount(
    data: AccountPoolData,
    getSysProxy: (() => string | undefined) | undefined,
    opts: { firstRun: boolean },
  ): AccountPoolData {
    if (data.accounts.some((a) => a.systemHome)) return data
    if (data.primarySeeded === true) return data
    if (data.primaryDismissed === true && data.accounts.length > 0) return data
    if (!opts.firstRun) {
      data.primarySeeded = true
      return this.persist(data)
    }

    const sysProxy = getSysProxy?.()
    const primary: ManagedAccount = {
      id: 'acc_primary',
      alias: 'Primary account (system sign-in)',
      defaultAlias: true,
      dir: '',
      systemHome: true,
      ...(sysProxy ? { proxyUrl: sysProxy } : {}),
      enabled: true,
      createdAt: Date.now(),
      cooldowns: {},
      quotas: {},
    }

    data.accounts.unshift(primary)
    data.primaryAccountId = primary.id
    data.primarySeeded = true
    return this.persist(data)
  }

  normalizeLegacyPrimary(data: AccountPoolData): AccountPoolData {
    const primary = data.accounts.find((a) => a.id === 'acc_primary' || a.systemHome)
    if (!primary) return data
    let changed = false
    if (!primary.systemHome || primary.dir) {
      primary.dir = ''
      primary.systemHome = true
      primary.alias = 'Primary account (system sign-in)'
      primary.defaultAlias = true
      data.primaryAccountId = primary.id
      changed = true
    }
    if (process.platform === 'win32') {
      try {
        const credFile = join(this.baseDir, '.primary-credential.json')
        if (existsSync(credFile)) {
          const parsed = JSON.parse(readFileSync(credFile, 'utf8')) as { email?: string }
          if (parsed && typeof parsed.email === 'string' && parsed.email && primary.email !== parsed.email) {
            primary.email = parsed.email
            changed = true
          }
        }
      } catch {
        // best-effort credential email heal
      }
    }
    if (changed) return this.persist(data)
    return data
  }
}
