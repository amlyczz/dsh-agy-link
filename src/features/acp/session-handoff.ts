// Atomic per-session ownership claim and confirmed cross-process handoff.
//
// `agy` stores each conversation in a shared SQLite/proto trajectory without
// cross-process locking. Two concurrent `session/resume` calls (across two
// processes, or racing inside one process) corrupt step indices and crash the
// executor. This module serializes ownership claims per `sessionId` and refuses
// to hand off when a previous holder cannot be confirmed closed or terminated.

import type { EventEmitter } from 'node:events'
import { AcpRpcError } from './session-ops.ts'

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

export class AcpSessionHandoffError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AcpSessionHandoffError'
  }
}

export interface CloseConfirmedHost {
  isAlive(): boolean
  hasPendingPromptFor(sessionId: string): boolean
  cancelSession(sessionId: string): void
  waitPromptSettled(sessionId: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean>
  requestClose(sessionId: string, timeoutMs: number, signal?: AbortSignal): Promise<void>
  clearSessionState(sessionId: string): void
}

/**
 * Cancel any in-flight prompt, wait for it to settle, then confirm `session/close`
 * without swallowing RPC errors or timeouts. Clears local session state ONLY
 * once the server confirms close, returns `-32002` (already gone), or exits.
 */
export async function confirmSessionClose(
  host: CloseConfirmedHost,
  sessionId: string,
  timeoutMs = 3_000,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) throw new Error(`ACP closeSession for ${sessionId} aborted`)
  if (!host.isAlive()) {
    host.clearSessionState(sessionId)
    return true
  }
  const deadline = Date.now() + timeoutMs
  try { host.cancelSession(sessionId) } catch { /* peer may already be closing */ }
  while (host.hasPendingPromptFor(sessionId) && host.isAlive()) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return false
    const settled = await host.waitPromptSettled(sessionId, remaining, signal)
    if (signal?.aborted) throw new Error(`ACP closeSession for ${sessionId} aborted`)
    if (!settled) return false
  }
  if (!host.isAlive()) {
    host.clearSessionState(sessionId)
    return true
  }
  const remaining = Math.max(1, deadline - Date.now())
  try {
    await host.requestClose(sessionId, remaining, signal)
    host.clearSessionState(sessionId)
    return true
  } catch (err) {
    if (signal?.aborted) throw err
    if (!host.isAlive() || (err instanceof AcpRpcError && err.code === -32002)) {
      host.clearSessionState(sessionId)
      return true
    }
    return false
  }
}

export interface SessionHolderLike {
  readonly pid?: number | null
  readonly sessionCount?: number
  isAlive(): boolean
  hasOpenSession?: (sessionId: string) => boolean
  cancelSession?: (sessionId: string) => void
  /** Strict close that resolves `true` ONLY when close/exit is confirmed. */
  closeSessionConfirmed?: (sessionId: string, timeoutMs?: number, signal?: AbortSignal) => Promise<boolean>
  /** Legacy/mock close fallback when `closeSessionConfirmed` is absent. */
  closeSession?: (sessionId: string) => Promise<void>
}

const SESSION_HANDOFF_CLOSE_MS = 3_000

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
 * Per-session FIFO async lock. Abortable while waiting so a cancelled caller
 * exits immediately without stalling later waiters or corrupting queue order.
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
        cleanup()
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
 * Release `sessionId` from every OTHER live ACP process (resident or draining)
 * before `except` calls `session/resume`.
 *
 * Unlike best-effort cleanup, this distinguishes confirmed close from timeout
 * or RPC error:
 * - If a peer fails to confirm close and holds ONLY `sessionId`, it is forcibly
 *   terminated via `forceTerminate` (when provided) so it cannot keep writing.
 * - If a peer shares other live sessions or remains alive after termination,
 *   this throws `AcpSessionHandoffError` so the caller refuses to dual-resume.
 *
 * Note: closing a draining peer's session cancels background work attached to
 * that session on the old process so the newly resumed process owns the
 * trajectory exclusively.
 */
export async function releaseOtherSessionHolders<P extends SessionHolderLike>(
  candidates: Iterable<P>,
  sessionId: string,
  opts: {
    except?: P
    signal?: AbortSignal
    log?: (msg: string) => void
    closeTimeoutMs?: number
    forceTerminate?: (proc: P) => void
  } = {},
): Promise<number> {
  if (sessionId === '') return 0
  if (opts.signal?.aborted) throw new Error(`ACP session ownership handoff for ${sessionId} aborted`)
  const seen = new Set<P>()
  const holders: P[] = []
  for (const proc of candidates) {
    if (proc === opts.except || seen.has(proc)) continue
    seen.add(proc)
    if (!proc.isAlive() || typeof proc.hasOpenSession !== 'function' || !proc.hasOpenSession(sessionId)) continue
    holders.push(proc)
  }
  const timeoutMs = opts.closeTimeoutMs ?? SESSION_HANDOFF_CLOSE_MS
  for (const proc of holders) {
    if (opts.signal?.aborted) throw new Error(`ACP session ownership handoff for ${sessionId} aborted`)
    const hadOtherSessions = (proc.sessionCount ?? 1) > 1
    opts.log?.(
      `[acp-pool] releasing session ${sessionId} from pid=${proc.pid ?? '?'} before resuming on pid=${opts.except?.pid ?? 'new'}`,
    )
    try { proc.cancelSession?.(sessionId) } catch { /* peer may already be closing */ }

    let confirmed = false
    if (typeof proc.closeSessionConfirmed === 'function') {
      confirmed = await proc.closeSessionConfirmed(sessionId, timeoutMs, opts.signal)
    } else if (typeof proc.closeSession === 'function') {
      const outcome = await waitLegacyClose(proc.closeSession(sessionId), timeoutMs, opts.signal)
      if (outcome === 'aborted') throw new Error(`ACP session ownership handoff for ${sessionId} aborted`)
      confirmed = outcome === 'closed' || !proc.isAlive()
    } else {
      confirmed = !proc.isAlive()
    }

    if (opts.signal?.aborted) throw new Error(`ACP session ownership handoff for ${sessionId} aborted`)
    if (confirmed || !proc.isAlive()) continue

    if (!hadOtherSessions && opts.forceTerminate) {
      opts.log?.(
        `[acp-pool] pid=${proc.pid ?? '?'} did not confirm close for ${sessionId} within ${timeoutMs}ms — forcibly terminating isolated peer`,
      )
      opts.forceTerminate(proc)
      if (!proc.isAlive()) continue
    }
    throw new AcpSessionHandoffError(
      `ACP session ownership handoff failed for ${sessionId}: previous pid=${proc.pid ?? '?'} did not confirm close`,
    )
  }
  return holders.length
}
