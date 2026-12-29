// Shared cross-process advisory file lock (<file>.lock) and retry-safe
// atomic rename/cleanup helpers for JSON state stores (pool.json, sessions.json).
//
// Invariants:
// - Lock acquisition, same-process ownership registration, and release execute
//   in uninterrupted synchronous turns (no `await` gap where a sync write in the
//   same process could see the lock file without ownership and self-block).
// - Contention polling stays async in `withFileLockAsync` so the event loop is
//   never blocked waiting on another process.
// - A lock held by a live PID is never stolen merely because elapsed time > staleMs.
// - Stale lock recovery is serialized via a sibling `<lock>.reclaim` guard and
//   re-verifies the exact observed `(raw, mtimeMs)` before unlinking to prevent TOCTOU.
// - Every loop branch enforces `deadline` and sleeps on failure (no infinite spin).
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { mkdir, unlink } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

export interface FileLockOptions {
  timeoutMs?: number
  pollIntervalMs?: number
  staleMs?: number
}

interface LockPayload {
  pid: number
  acquiredAt: number
  nonce: string
}

type LockInspect =
  | { kind: 'missing' }
  | { kind: 'alive' }
  | { kind: 'young_unparsed' }
  | { kind: 'stale'; raw: string; mtimeMs: number }

const DEFAULT_TIMEOUT_MS = 5_000
const DEFAULT_POLL_MS = 15
const DEFAULT_STALE_MS = 15_000

// Module-wide same-process ownership maps:
// - heldLocks: lock is actively held inside a running callback.
// - orphanLocks: callback exited, but Windows transiently failed unlink/read;
//   retains exact nonce so this process opportunistically recovers its own lock
//   without permanently self-deadlocking on a live PID.
const heldLocks = new Map<string, string>()
const owners = new AsyncLocalStorage<ReadonlyMap<string, string>>()
const orphanLocks = new Map<string, string>()

function isTransientFsCode(code: string | undefined): boolean {
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES'
}

function normalizeLockKey(lockFile: string): string {
  const full = resolve(lockFile)
  return process.platform === 'win32' ? full.toLowerCase() : full
}

function isPidAlive(pid: number | undefined): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

export function sleepBriefSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    const until = Date.now() + ms
    while (Date.now() < until) {
      // fallback busy wait when SharedArrayBuffer is unavailable
    }
  }
}

export function sleepAsync(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

export function safeUnlinkSync(file: string): void {
  try {
    unlinkSync(file)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code !== 'ENOENT') console.error('[dsh-agy-link] unlink failed: ' + String(err))
  }
}

export async function safeUnlinkAsync(file: string): Promise<void> {
  await unlink(file).catch((err: unknown) => {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code !== 'ENOENT') console.error('[dsh-agy-link] unlink failed: ' + String(err))
  })
}

/** Rename with bounded backoff retries for Windows EBUSY/EPERM/EACCES transient locks. */
export function renameWithRetrySync(src: string, dst: string): void {
  let lastErr: unknown
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      renameSync(src, dst)
      return
    } catch (err) {
      lastErr = err
      const code = (err as NodeJS.ErrnoException)?.code
      if (attempt < 4 && (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES')) {
        sleepBriefSync(5 * (attempt + 1))
        continue
      }
      break
    }
  }
  throw lastErr
}

function inspectLockState(lockFile: string, staleMs: number): LockInspect {
  let mtimeMs: number
  let raw: string
  try {
    mtimeMs = statSync(lockFile).mtimeMs
    raw = readFileSync(lockFile, 'utf8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return { kind: 'missing' }
    return { kind: 'young_unparsed' }
  }
  try {
    const parsed = JSON.parse(raw) as Partial<LockPayload>
    if (typeof parsed?.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      // Never steal a lock owned by a living process solely due to age.
      return isPidAlive(parsed.pid) ? { kind: 'alive' } : { kind: 'stale', raw, mtimeMs }
    }
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err
  }
  return Date.now() - mtimeMs > staleMs
    ? { kind: 'stale', raw, mtimeMs }
    : { kind: 'young_unparsed' }
}

function tryCreateLockFileSync(file: string, payload: string): boolean {
  let fd: number | null = null
  try {
    fd = openSync(file, 'wx', 0o600)
    if (writeSync(fd, payload) !== Buffer.byteLength(payload)) throw new Error('Incomplete lock payload')
    const written = fd
    fd = null
    try { closeSync(written) } catch (err) {
      safeUnlinkSync(file)
      throw err
    }
    return true
  } catch (err) {
    if (fd !== null) {
      try { closeSync(fd) } catch (closeErr) { console.error('[dsh-agy-link] lock close failed:', closeErr) }
      safeUnlinkSync(file)
    }
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'EEXIST') return false
    throw err
  }
}

/** Unlink with bounded backoff retries for Windows EBUSY/EPERM/EACCES transient locks. */
function unlinkWithRetrySync(file: string): boolean {
  let lastErr: unknown
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      unlinkSync(file)
      return true
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') return true
      lastErr = err
      if (attempt < 5 && isTransientFsCode(code)) {
        sleepBriefSync(3 * (attempt + 1))
        continue
      }
      break
    }
  }
  console.error('[dsh-agy-link] lock unlink failed after retries: ' + String(lastErr))
  return false
}

function readLockTextWithRetrySync(file: string): { kind: 'ok'; raw: string } | { kind: 'missing' } | { kind: 'error' } {
  let lastErr: unknown
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      return { kind: 'ok', raw: readFileSync(file, 'utf8') }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') return { kind: 'missing' }
      lastErr = err
      if (attempt < 5 && isTransientFsCode(code)) {
        sleepBriefSync(3 * (attempt + 1))
        continue
      }
      break
    }
  }
  console.error('[dsh-agy-link] lock release read failed: ' + String(lastErr))
  return { kind: 'error' }
}

/** Attempt to clear a previously unreleased lock belonging to this exact process nonce. */
function tryClearOwnOrphanLockSync(lockFile: string, key: string): void {
  const orphanNonce = orphanLocks.get(key)
  if (!orphanNonce || heldLocks.has(key)) return
  const res = readLockTextWithRetrySync(lockFile)
  if (res.kind === 'missing') {
    orphanLocks.delete(key)
    return
  }
  if (res.kind !== 'ok') return
  try {
    const parsed = JSON.parse(res.raw) as Partial<LockPayload>
    if (parsed.nonce !== orphanNonce) {
      orphanLocks.delete(key)
      return
    }
  } catch {
    // Wait for valid JSON or stale grace period rather than guessing.
    return
  }
  if (unlinkWithRetrySync(lockFile)) orphanLocks.delete(key)
}

function tryAcquireOwnedLockSync(lockFile: string, key: string, nonce: string, payload: string): boolean {
  // Never acquire a second lock handle on top of our own process's active lock.
  if (heldLocks.has(key)) return false
  if (orphanLocks.has(key)) tryClearOwnOrphanLockSync(lockFile, key)
  if (!tryCreateLockFileSync(lockFile, payload)) return false
  heldLocks.set(key, nonce)
  orphanLocks.delete(key)
  return true
}

function releaseLockFileByNonceSync(file: string, nonce: string): 'released' | 'retained' {
  const res = readLockTextWithRetrySync(file)
  if (res.kind === 'missing') return 'released'
  if (res.kind === 'error') return 'retained'
  try {
    const parsed = JSON.parse(res.raw) as Partial<LockPayload>
    if (parsed.nonce !== nonce) return 'released'
  } catch (err) {
    console.error('[dsh-agy-link] lock release parse failed: ' + String(err))
    return 'retained'
  }
  return unlinkWithRetrySync(file) ? 'released' : 'retained'
}

function releaseOwnedLockSync(lockFile: string, key: string, nonce: string): void {
  let retained = false
  try {
    if (heldLocks.get(key) === nonce) {
      retained = releaseLockFileByNonceSync(lockFile, nonce) === 'retained'
    }
  } finally {
    if (heldLocks.get(key) === nonce) {
      heldLocks.delete(key)
      if (retained) orphanLocks.set(key, nonce)
      else if (orphanLocks.get(key) === nonce) orphanLocks.delete(key)
    }
  }
}

/**
 * Serialized stale-lock reclamation using a sibling `<lock>.reclaim` guard.
 * Re-reads and verifies the exact observed `(raw, mtimeMs)` under the guard so
 * two racing reclaimers cannot delete a newborn lock acquired by the winner.
 */
function tryReclaimStaleLockSync(
  lockFile: string,
  key: string,
  observed: { raw: string; mtimeMs: number },
  staleMs: number,
  depth = 0,
): boolean {
  if (heldLocks.has(key)) return false
  const reclaimFile = lockFile + '.reclaim'
  const reclaimNonce = randomBytes(8).toString('hex')
  const reclaimPayload = JSON.stringify({
    pid: process.pid,
    acquiredAt: Date.now(),
    nonce: reclaimNonce,
  } satisfies LockPayload)
  const reclaimKey = normalizeLockKey(reclaimFile)
  if (!tryAcquireOwnedLockSync(reclaimFile, reclaimKey, reclaimNonce, reclaimPayload)) {
    // Guard recovery needs its own exclusive guard as well. Fail closed at
    // bounded depth rather than ever unlinking an unprotected replacement.
    if (depth >= 3) return false
    const rState = inspectLockState(reclaimFile, staleMs)
    if (rState.kind === 'stale') tryReclaimStaleLockSync(reclaimFile, reclaimKey, rState, staleMs, depth + 1)
    return false
  }
  try {
    if (heldLocks.has(key)) return false
    const current = inspectLockState(lockFile, staleMs)
    if (
      current.kind === 'stale'
      && current.raw === observed.raw
      && current.mtimeMs === observed.mtimeMs
    ) {
      return unlinkWithRetrySync(lockFile)
    }
    return false
  } finally {
    releaseOwnedLockSync(reclaimFile, reclaimKey, reclaimNonce)
  }
}

export function withFileLockSync<T>(targetFile: string, fn: () => T, opts?: FileLockOptions): T {
  const lockFile = targetFile + '.lock'
  const key = normalizeLockKey(lockFile)
  const owner = heldLocks.get(key)
  if (owner) {
    if (owners.getStore()?.get(key) === owner) return fn()
    throw new Error(`File lock already held by another local owner: ${lockFile}`)
  }

  const timeoutMs = Number.isFinite(opts?.timeoutMs) ? opts!.timeoutMs! : 150
  const pollMs = opts?.pollIntervalMs ?? DEFAULT_POLL_MS
  const staleMs = opts?.staleMs ?? DEFAULT_STALE_MS
  const deadline = Date.now() + timeoutMs
  const nonce = randomBytes(8).toString('hex')
  const payload = JSON.stringify({ pid: process.pid, acquiredAt: Date.now(), nonce } satisfies LockPayload)
  mkdirSync(dirname(targetFile), { recursive: true })

  for (;;) {
    if (tryAcquireOwnedLockSync(lockFile, key, nonce, payload)) break
    const state = inspectLockState(lockFile, staleMs)
    if (state.kind === 'stale') {
      if (tryReclaimStaleLockSync(lockFile, key, state, staleMs)) {
        if (tryAcquireOwnedLockSync(lockFile, key, nonce, payload)) break
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out acquiring file lock: ${lockFile}`)
    }
    sleepBriefSync(Math.max(1, Math.min(pollMs, deadline - Date.now())))
  }

  try {
    return owners.run(new Map(owners.getStore()).set(key, nonce), fn)
  } finally {
    releaseOwnedLockSync(lockFile, key, nonce)
  }
}

export async function withFileLockAsync<T>(targetFile: string, fn: () => Promise<T>, opts?: FileLockOptions): Promise<T> {
  const lockFile = targetFile + '.lock'
  const key = normalizeLockKey(lockFile)
  const timeoutMs = Number.isFinite(opts?.timeoutMs) ? opts!.timeoutMs! : DEFAULT_TIMEOUT_MS
  const pollMs = opts?.pollIntervalMs ?? DEFAULT_POLL_MS
  const staleMs = opts?.staleMs ?? DEFAULT_STALE_MS
  const deadline = Date.now() + timeoutMs
  const nonce = randomBytes(8).toString('hex')
  const payload = JSON.stringify({ pid: process.pid, acquiredAt: Date.now(), nonce } satisfies LockPayload)
  await mkdir(dirname(targetFile), { recursive: true })

  for (;;) {
    // Acquire + register in heldLocks synchronously with zero await gap.
    if (tryAcquireOwnedLockSync(lockFile, key, nonce, payload)) break
    if (!heldLocks.has(key)) {
      const state = inspectLockState(lockFile, staleMs)
      if (state.kind === 'stale') {
        if (tryReclaimStaleLockSync(lockFile, key, state, staleMs)) {
          if (tryAcquireOwnedLockSync(lockFile, key, nonce, payload)) break
        }
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out acquiring file lock: ${lockFile}`)
    }
    await sleepAsync(pollMs)
  }

  try {
    return await owners.run(new Map(owners.getStore()).set(key, nonce), fn)
  } finally {
    releaseOwnedLockSync(lockFile, key, nonce)
  }
}

// Only JSON stores opt into revocation. Their async phase reads disk and
// writes private temp files; the final beginCommit() check and rename MUST be
// synchronous. The nonce is a path generation, retired on lock release.
const preparations = new Map<string, string>()

export function withStoreLockSync<T>(file: string, fn: () => T): T {
  const lockFile = file + '.lock'
  const key = normalizeLockKey(lockFile)
  const generation = preparations.get(key)
  if (generation !== undefined) {
    preparations.delete(key)
    releaseOwnedLockSync(lockFile, key, generation)
  }
  return withFileLockSync(file, fn)
}

export async function withStoreLockAsync(file: string, prepare: (beginCommit: () => boolean) => Promise<void>): Promise<void> {
  const key = normalizeLockKey(file + '.lock')
  for (let attempt = 0; attempt < 4; attempt++) {
    const completed = await withFileLockAsync(file, async () => {
      const generation = heldLocks.get(key)!
      preparations.set(key, generation)
      const current = () => preparations.get(key) === generation
      let committing = false
      try {
        await prepare(() => {
          if (!current()) return false
          preparations.delete(key)
          committing = true
          return true
        })
        return committing || current()
      } finally {
        if (current()) preparations.delete(key)
      }
    })
    if (completed) return
  }
  throw new Error('Store preparation repeatedly superseded: ' + file)
}
