// Cross-process slot lock with process-liveness probing.
//
// MOVED VERBATIM from src/host/credential-slot.ts (Phase 5g). File path,
// stale window, poll interval, lock payload and error types are unchanged.
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AbortedWaitError, WaitTimeoutError } from './errors.ts'

/**
 * Detect whether an external process by PID is currently running.
 * Uses process.kill(pid, 0) which tests for process existence without sending a signal.
 * - Returns true if the process exists (including EPERM when owned by another user).
 * - Returns false if ESRCH (process does not exist / exited), or if the PID is invalid.
 */
export function isProcessAlive(pid: number | undefined | null): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'EPERM') return true
    return false
  }
}

export const SLOT_LOCK_NAME = '.credential-slot.lock'
export const SLOT_LOCK_STALE_MS = 45_000

export function slotLockFilePath(baseDir: string): string {
  return join(baseDir, SLOT_LOCK_NAME)
}

export interface SlotLockData {
  pid: number
  acquiredAt: number
  holder?: string
  nonce?: string
}

function errnoCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException)?.code
}

function inspectAndReclaimStaleLock(lockFile: string, log: (msg: string) => void): boolean {
  let isStale = false
  let staleSnapshot = ''
  try {
    const content = readFileSync(lockFile, 'utf8')
    staleSnapshot = content
    const parsed = JSON.parse(content) as SlotLockData
    if (typeof parsed.pid === 'number') {
      if (!isProcessAlive(parsed.pid)) {
        isStale = true
        log(`[agy-link] removing stale slot lock from dead process ${parsed.pid} (instant self-heal)`)
      } else if (Date.now() - (parsed.acquiredAt || 0) > SLOT_LOCK_STALE_MS) {
        isStale = true
        log(`[agy-link] removing stale slot lock exceeding ${SLOT_LOCK_STALE_MS}ms timeout`)
      }
    } else {
      isStale = true
    }
  } catch {
    isStale = true
  }
  if (!isStale) return false
  // Guard against stale-lock reclaim TOCTOU: move aside first, verify we did
  // not race a fresh acquirer, and restore if a different live lock appeared.
  const staleTmp = `${lockFile}.stale.${process.pid}.${randomBytes(4).toString('hex')}`
  try {
    renameSync(lockFile, staleTmp)
    let movedContent = ''
    try { movedContent = readFileSync(staleTmp, 'utf8') } catch { movedContent = '' }
    if (staleSnapshot !== '' && movedContent !== '' && movedContent !== staleSnapshot) {
      try { renameSync(staleTmp, lockFile) } catch (err) {
        if (errnoCode(err) !== 'EEXIST') log(`[agy-link] failed to restore active slot lock: ${String(err)}`)
      }
    } else {
      try { unlinkSync(staleTmp) } catch (err) {
        if (errnoCode(err) !== 'ENOENT') log(`[agy-link] failed to remove stale slot lock temp file: ${String(err)}`)
      }
    }
  } catch (err) {
    if (errnoCode(err) !== 'ENOENT') log(`[agy-link] failed to reclaim stale slot lock: ${String(err)}`)
  }
  return true
}

/**
 * Acquire a cross-process lock for the Windows credential slot.
 * Inspects any existing lock's PID via `process.kill(pid, 0)`.
 * If the recorded holder process has crashed/exited, the dead lock is reclaimed
 * immediately instead of stalling for timeout.
 */
export async function acquireCrossProcessSlotLock(
  baseDir: string,
  options: {
    timeoutMs?: number
    pollIntervalMs?: number
    signal?: AbortSignal
    log?: (msg: string) => void
    holder?: string
  } = {},
): Promise<() => void> {
  const lockFile = slotLockFilePath(baseDir)
  const timeoutMs = options.timeoutMs ?? 15_000
  const pollMs = options.pollIntervalMs ?? 50
  const log = options.log ?? ((): void => {})
  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : 0

  try {
    mkdirSync(baseDir, { recursive: true })
  } catch (err) {
    if (errnoCode(err) !== 'EEXIST') {
      log(`[agy-link] failed to create slot lock dir ${baseDir}: ${String(err)}`)
    }
  }

  for (;;) {
    if (options.signal?.aborted) {
      throw new AbortedWaitError('aborted while waiting for cross-process slot lock')
    }

    if (existsSync(lockFile) && !inspectAndReclaimStaleLock(lockFile, log)) {
      if (deadline > 0 && Date.now() >= deadline) {
        throw new WaitTimeoutError('timed out waiting for cross-process slot lock')
      }
      await new Promise((r) => setTimeout(r, pollMs))
      continue
    }

    // Atomic exclusive creation (`O_CREAT | O_EXCL` via `wx`): never overwrite
    // an active lock via Windows MoveFileExW/renameSync.
    const nonce = randomBytes(8).toString('hex')
    const payload: SlotLockData = {
      pid: process.pid,
      acquiredAt: Date.now(),
      holder: options.holder,
      nonce,
    }
    try {
      writeFileSync(lockFile, JSON.stringify(payload), { flag: 'wx', encoding: 'utf8' })
      let released = false
      return () => {
        if (released) return
        released = true
        try {
          if (existsSync(lockFile)) {
            const raw = readFileSync(lockFile, 'utf8')
            const parsed = JSON.parse(raw) as SlotLockData
            if (parsed.pid === process.pid && (parsed.nonce === undefined || parsed.nonce === nonce)) {
              unlinkSync(lockFile)
            }
          }
        } catch (err) {
          if (errnoCode(err) !== 'ENOENT') log(`[agy-link] failed to release slot lock: ${String(err)}`)
        }
      }
    } catch (err) {
      if (errnoCode(err) !== 'EEXIST') log(`[agy-link] slot lock acquire attempt failed: ${String(err)}`)
    }

    if (deadline > 0 && Date.now() >= deadline) {
      throw new WaitTimeoutError('timed out waiting for cross-process slot lock')
    }

    await new Promise((r) => setTimeout(r, pollMs))
  }
}