// Pool-local atomic per-session ownership claim and confirmed cross-process handoff.
//
// Invariant & scope: `SessionClaimLock` and `releaseOtherSessionHolders` enforce
// non-overlapping release -> openSession({ resumeId }) ownership within a single
// `AcpSessionPool` (one DSH host process). They prevent two `agy acp` processes
// managed by the same pool from concurrently resuming and writing to the same
// trajectory, and serialize same-process `openSession({ resumeId })` calls.
// They do NOT coordinate across independent DSH instances or external `agy`
// processes; a later turn in this pool on a different key may still claim the
// session by cancelling and confirm-closing the prior holder first.
import type { EventEmitter } from 'node:events'
import { AcpRpcError } from './session-ops.ts'

export class AcpSessionHandoffError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AcpSessionHandoffError'
  }
}

export const DEFAULT_HANDOFF_CLOSE_MS = 3_000
/** Exceeds killTree's 3 s POSIX SIGTERM -> SIGKILL escalation window. */
export const DEFAULT_HANDOFF_EXIT_MS = 5_000
/** Cap confirmed-closed tombstones per long-lived process (unresolved closes are never evicted). */
export const MAX_CLOSING_TOMBSTONES = 256

/**
 * Tracks per-session closing tombstones and in-flight approval callbacks so
 * closing/closed sessions fail closed immediately — both for new requests and
 * for pre-close approvals that resolve asynchronously after closing begins.
 */
export class ClosingSessionGuard {
  private readonly tombstones = new Set<string>()
  private readonly pendingApprovals = new Map<string, Set<() => void>>()

  isClosing(sessionId: string): boolean { return sessionId !== '' && this.tombstones.has(sessionId) }
  clearTombstone(sessionId: string): void { this.tombstones.delete(sessionId) }
  clearAll(): void { this.tombstones.clear(); this.pendingApprovals.clear() }

  markClosing(sessionId: string, isStillOpen: (sid: string) => boolean): void {
    this.tombstones.delete(sessionId)
    this.tombstones.add(sessionId)
    if (this.tombstones.size > MAX_CLOSING_TOMBSTONES) {
      for (const old of this.tombstones) {
        if (this.tombstones.size <= MAX_CLOSING_TOMBSTONES) break
        if (!isStillOpen(old) && old !== sessionId) this.tombstones.delete(old)
      }
    }
    const pending = this.pendingApprovals.get(sessionId)
    if (pending) {
      this.pendingApprovals.delete(sessionId)
      for (const cancel of [...pending]) cancel()
    }
  }

  /** Run an async approval handler; cancels immediately on `markClosing` and re-checks on resolve. */
  dispatchApproval<T>(
    sessionId: string,
    handler: () => Promise<T | null>,
    fallback: () => T,
    cancelled: T,
    send: (outcome: T) => void,
  ): void {
    let responded = false
    let set = this.pendingApprovals.get(sessionId)
    if (!set) { set = new Set(); this.pendingApprovals.set(sessionId, set) }
    const reply = (outcome: T) => {
      if (responded) return
      responded = true
      set?.delete(cancelNow)
      if (set && set.size === 0) this.pendingApprovals.delete(sessionId)
      send(outcome)
    }
    const cancelNow = () => reply(cancelled)
    set.add(cancelNow)
    void handler()
      .then((outcome) => reply(this.isClosing(sessionId) ? cancelled : (outcome ?? fallback())))
      .catch(() => reply(cancelled))
  }
}

/** Wait until `ee` emits `rpc-settled` for `sessionId` (or `exit`), timeout, or abort. */
export function waitPromptSettledOnEmitter(
  ee: EventEmitter,
  sessionId: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    let done = false
    const finish = (ok: boolean) => {
      if (done) return
      done = true
      clearTimeout(timer)
      ee.off('rpc-settled', onSettled)
      ee.off('exit', onExit)
      signal?.removeEventListener('abort', onAbort)
      resolve(ok)
    }
    const onSettled = (sid: string) => { if (sid === '' || sid === sessionId) finish(true) }
    const onExit = () => finish(true)
    const onAbort = () => finish(false)
    ee.on('rpc-settled', onSettled)
    ee.once('exit', onExit)
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => finish(false), timeoutMs)
    timer.unref?.()
  })
}

/** Wait until `hasExited()` becomes true (via `exit` event), timeout, or abort. */
export function waitExitOnEmitter(
  ee: EventEmitter,
  hasExited: () => boolean,
  timeoutMs = DEFAULT_HANDOFF_EXIT_MS,
  signal?: AbortSignal,
): Promise<boolean> {
  if (hasExited()) return Promise.resolve(true)
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    let done = false
    const finish = (ok: boolean) => {
      if (done) return
      done = true
      clearTimeout(timer)
      ee.off('exit', onExit)
      signal?.removeEventListener('abort', onAbort)
      resolve(ok)
    }
    const onExit = () => finish(true)
    const onAbort = () => finish(false)
    ee.once('exit', onExit)
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => finish(hasExited()), Math.max(1, timeoutMs))
    timer.unref?.()
    if (hasExited()) finish(true)
  })
}

export interface CloseConfirmedHost {
  isAlive(): boolean
  hasExited(): boolean
  waitForExit(timeoutMs: number, signal?: AbortSignal): Promise<boolean>
  hasPendingPromptFor(sessionId: string): boolean
  cancelSession(sessionId: string): void
  waitPromptSettled(sessionId: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean>
  requestClose(sessionId: string, timeoutMs: number, signal?: AbortSignal): Promise<void>
  clearSessionState(sessionId: string): void
}

/**
 * Cancel any in-flight prompt, wait for it to settle, then confirm `session/close`
 * without swallowing RPC errors or timeouts. Clears local session state ONLY
 * once the server confirms close, returns `-32002` (already gone), or the child
 * process has actually exited (never merely because `close()` flipped `alive`).
 */
export async function confirmSessionClose(
  host: CloseConfirmedHost,
  sessionId: string,
  timeoutMs = DEFAULT_HANDOFF_CLOSE_MS,
  signal?: AbortSignal,
  opts?: { skipCancel?: boolean },
): Promise<boolean> {
  if (signal?.aborted) throw new Error(`ACP closeSession for ${sessionId} aborted`)
  if (host.hasExited()) {
    host.clearSessionState(sessionId)
    return true
  }
  const deadline = Date.now() + timeoutMs
  if (!host.isAlive()) {
    const exited = await host.waitForExit(Math.max(1, deadline - Date.now()), signal)
    if (signal?.aborted) throw new Error(`ACP closeSession for ${sessionId} aborted`)
    if (exited && host.hasExited()) {
      host.clearSessionState(sessionId)
      return true
    }
    return false
  }
  if (!opts?.skipCancel) {
    try { host.cancelSession(sessionId) } catch { /* peer may already be closing */ }
  }
  while (host.hasPendingPromptFor(sessionId) && host.isAlive()) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return false
    const settled = await host.waitPromptSettled(sessionId, remaining, signal)
    if (signal?.aborted) throw new Error(`ACP closeSession for ${sessionId} aborted`)
    if (!settled) return false
  }
  if (host.hasExited()) {
    host.clearSessionState(sessionId)
    return true
  }
  if (!host.isAlive()) {
    const exited = await host.waitForExit(Math.max(1, deadline - Date.now()), signal)
    if (signal?.aborted) throw new Error(`ACP closeSession for ${sessionId} aborted`)
    if (exited && host.hasExited()) {
      host.clearSessionState(sessionId)
      return true
    }
    return false
  }
  const remaining = Math.max(1, deadline - Date.now())
  try {
    await host.requestClose(sessionId, remaining, signal)
    host.clearSessionState(sessionId)
    return true
  } catch (err) {
    if (signal?.aborted) throw err
    if (host.hasExited() || (err instanceof AcpRpcError && err.code === -32002)) {
      host.clearSessionState(sessionId)
      return true
    }
    if (!host.isAlive()) {
      const exited = await host.waitForExit(Math.max(1, deadline - Date.now()), signal)
      if (signal?.aborted) throw new Error(`ACP closeSession for ${sessionId} aborted`)
      if (exited && host.hasExited()) {
        host.clearSessionState(sessionId)
        return true
      }
    }
    return false
  }
}

export interface SessionHolderLike {
  readonly pid?: number | null
  readonly sessionCount?: number
  isAlive(): boolean
  /** True only once the OS child process has actually terminated (`close`/`exit`). */
  hasExited?: () => boolean
  waitForExit?: (timeoutMs?: number, signal?: AbortSignal) => Promise<boolean>
  hasOpenSession?: (sessionId: string) => boolean
  cancelSession?: (sessionId: string) => void
  /** Strict close that resolves `true` ONLY when close/exit is confirmed. */
  closeSessionConfirmed?: (sessionId: string, timeoutMs?: number, signal?: AbortSignal, opts?: { skipCancel?: boolean }) => Promise<boolean>
  /** Minimal-mock fallback when `closeSessionConfirmed` is absent (treats error/timeout as unresolved). */
  closeSession?: (sessionId: string) => Promise<void>
}

function isProcessExited(proc: SessionHolderLike): boolean {
  return typeof proc.hasExited === 'function' ? proc.hasExited() : !proc.isAlive()
}

function waitAbortable(promise: Promise<unknown>, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      resolve(ok)
    }
    const onAbort = () => finish(false)
    signal?.addEventListener('abort', onAbort, { once: true })
    promise.then(() => finish(true), () => finish(true))
  })
}

async function waitLegacyClose(
  promise: Promise<void>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<'closed' | 'timeout' | 'error' | 'aborted'> {
  if (signal?.aborted) return 'aborted'
  return new Promise<'closed' | 'timeout' | 'error' | 'aborted'>((resolve) => {
    let done = false
    const finish = (status: 'closed' | 'timeout' | 'error' | 'aborted') => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(status)
    }
    const onAbort = () => finish('aborted')
    const timer = setTimeout(() => finish('timeout'), timeoutMs)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
    promise.then(() => finish('closed'), () => finish('error'))
  })
}

/**
 * Pool-local per-session FIFO async lock. Abortable while waiting so a
 * cancelled caller exits immediately without stalling later waiters.
 */
export class SessionClaimLock {
  private readonly queues = new Map<string, Promise<void>>()

  async run<T>(key: string, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    if (key === '') return fn()
    if (signal?.aborted) throw new Error(`ACP session claim for ${key} aborted`)
    const prev = this.queues.get(key)
    let release!: () => void
    const next = new Promise<void>((resolve) => { release = resolve })
    const tail = (prev ?? Promise.resolve()).then(() => next)
    this.queues.set(key, tail)
    const cleanup = () => {
      release()
      if (this.queues.get(key) === tail) this.queues.delete(key)
    }
    if (prev) {
      const acquired = await waitAbortable(prev, signal)
      if (!acquired) {
        // Release our gate but keep `tail` linked behind the active predecessor:
        // deleting it here would let a later caller bypass the still-running
        // holder and break per-session mutual exclusion.
        release()
        void tail.then(() => {
          if (this.queues.get(key) === tail) this.queues.delete(key)
        })
        throw new Error(`ACP session claim for ${key} aborted`)
      }
    }
    if (signal?.aborted) {
      cleanup()
      throw new Error(`ACP session claim for ${key} aborted`)
    }
    try {
      return await fn()
    } finally {
      cleanup()
    }
  }
}

/**
 * Release `sessionId` from every OTHER pool-owned ACP process (resident,
 * draining, or terminating) before `except` calls `session/resume`.
 *
 * - Distinguishes confirmed close from timeout/RPC error and never treats
 *   `!isAlive()` alone as process exit when `hasExited()` is still false.
 * - If an isolated single-session peer fails to confirm close, it is forcibly
 *   terminated via `forceTerminate` and awaited via `waitForExit()` until actual
 *   OS exit is observed.
 * - If a peer shares other live sessions or does not exit within `exitTimeoutMs`,
 *   throws `AcpSessionHandoffError` so the caller refuses to dual-resume.
 *
 * User-visible note: closing a draining peer's session intentionally cancels
 * background work attached to that session on the old process.
 */
export async function releaseOtherSessionHolders<P extends SessionHolderLike>(
  candidates: Iterable<P>,
  sessionId: string,
  opts: {
    except?: P
    signal?: AbortSignal
    log?: (msg: string) => void
    closeTimeoutMs?: number
    exitTimeoutMs?: number
    forceTerminate?: (proc: P) => void | boolean
  } = {},
): Promise<number> {
  if (sessionId === '') return 0
  if (opts.signal?.aborted) throw new Error(`ACP session ownership handoff for ${sessionId} aborted`)
  const seen = new Set<P>()
  const holders: P[] = []
  for (const proc of candidates) {
    if (proc === opts.except || seen.has(proc)) continue
    seen.add(proc)
    if (isProcessExited(proc)) continue
    if (typeof proc.hasOpenSession !== 'function' || !proc.hasOpenSession(sessionId)) continue
    holders.push(proc)
  }
  const timeoutMs = opts.closeTimeoutMs ?? DEFAULT_HANDOFF_CLOSE_MS
  const exitTimeoutMs = opts.exitTimeoutMs ?? DEFAULT_HANDOFF_EXIT_MS
  for (const proc of holders) {
    if (opts.signal?.aborted) throw new Error(`ACP session ownership handoff for ${sessionId} aborted`)
    opts.log?.(
      `[acp-pool] releasing session ${sessionId} from pid=${proc.pid ?? '?'} before resuming on pid=${opts.except?.pid ?? 'new'}`,
    )
    let cancelSent = false
    if (proc.isAlive() && typeof proc.cancelSession === 'function') {
      try {
        proc.cancelSession(sessionId)
        cancelSent = true
      } catch { /* peer may already be closing */ }
    }

    let confirmed = false
    if (typeof proc.closeSessionConfirmed === 'function') {
      confirmed = await proc.closeSessionConfirmed(sessionId, timeoutMs, opts.signal, cancelSent ? { skipCancel: true } : undefined)
    } else if (proc.isAlive() && typeof proc.closeSession === 'function') {
      const outcome = await waitLegacyClose(proc.closeSession(sessionId), timeoutMs, opts.signal)
      if (outcome === 'aborted') throw new Error(`ACP session ownership handoff for ${sessionId} aborted`)
      confirmed = outcome === 'closed' || isProcessExited(proc)
    } else {
      confirmed = isProcessExited(proc)
    }

    if (opts.signal?.aborted) throw new Error(`ACP session ownership handoff for ${sessionId} aborted`)
    if (confirmed || isProcessExited(proc)) continue

    // No await between observing the live sibling count and the pool's generation check.
    // Already terminating (`!isAlive()`, e.g. prior killTree still escalating): await actual exit.
    if (!proc.isAlive() && typeof proc.waitForExit === 'function') {
      const exited = await proc.waitForExit(exitTimeoutMs, opts.signal)
      if (opts.signal?.aborted) throw new Error(`ACP session ownership handoff for ${sessionId} aborted`)
      if (exited && isProcessExited(proc)) continue
    } else if ((proc.sessionCount ?? 1) <= 1 && opts.forceTerminate) {
      opts.log?.(
        `[acp-pool] pid=${proc.pid ?? '?'} did not confirm close for ${sessionId} within ${timeoutMs}ms — requesting retirement of isolated peer and awaiting exit`,
      )
      if (opts.forceTerminate(proc) === false) throw new AcpSessionHandoffError('ACP peer acquired another owner during handoff')
      const exited = typeof proc.waitForExit === 'function'
        ? await proc.waitForExit(exitTimeoutMs, opts.signal)
        : isProcessExited(proc)
      if (opts.signal?.aborted) throw new Error(`ACP session ownership handoff for ${sessionId} aborted`)
      if (exited && isProcessExited(proc)) continue
    }
    throw new AcpSessionHandoffError(
      `ACP session ownership handoff failed for ${sessionId}: previous pid=${proc.pid ?? '?'} did not confirm close or exit`,
    )
  }
  return holders.length
}
