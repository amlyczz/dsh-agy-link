// Two-level concurrency & identity lease coordinator for Gemini App.
//
// Level 1 (identitySlot): ref-counted identity lease. Same-account runs join
// concurrently up to `maxConcurrent` via the fast path; cross-account switches
// set a pending barrier, wait for old holders to drain, atomically switch
// account + upstream proxy, and wake all queued peers for the new account.
//
// Level 2 (dispatchLock): short-lived FIFO mutex (~3-6s) held ONLY during UI
// prompt submission so long-running tasks never block subsequent dispatches.

export interface IdentityLease {
  readonly accountId: string
  release(): void
}

export interface AcquireIdentityOptions {
  readonly accountId: string
  readonly proxyUrl?: string
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

export interface DispatchLockOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

export interface SlotCoordinatorHooks {
  /** Called once when switching the active desktop identity to `accountId`. */
  readonly onSwitchAccount: (accountId: string, signal?: AbortSignal) => Promise<void>
  /** Optional hook to hot-swap the local dynamic proxy gateway upstream. */
  readonly onSwitchProxy?: (proxyUrl: string | undefined, accountId: string) => Promise<void>
  /** Maximum concurrent tasks allowed per active identity (default: 15). */
  readonly maxConcurrent?: number
}

export interface SlotSnapshot {
  readonly activeAccountId: string | null
  readonly activeHolders: number
  readonly pendingSwitches: number
  readonly dispatchLocked: boolean
  readonly dispatchQueueLength: number
}

interface PendingWaiter {
  readonly accountId: string
  readonly proxyUrl?: string
  readonly signal?: AbortSignal
  readonly resolve: (lease: IdentityLease) => void
  readonly reject: (err: Error) => void
  settled: boolean
  cleanup: () => void
}

interface DispatchWaiter {
  readonly resolve: (release: () => void) => void
  readonly reject: (err: Error) => void
  settled: boolean
  cleanup: () => void
}

export class GeminiAppSlotError extends Error {
  readonly code: 'ABORTED' | 'SLOT_TIMEOUT' | 'DISPATCH_TIMEOUT'

  constructor(code: 'ABORTED' | 'SLOT_TIMEOUT' | 'DISPATCH_TIMEOUT', message: string) {
    super(message)
    this.name = 'GeminiAppSlotError'
    this.code = code
  }
}

export class GeminiAppSlotCoordinator {
  private readonly hooks: SlotCoordinatorHooks
  private maxConcurrent: number

  private activeAccountId: string | null = null
  private activeHolders = 0
  private switching = false
  private switchingAccount: { accountId: string; controller: AbortController } | null = null
  private readonly waiters: PendingWaiter[] = []

  private dispatchLocked = false
  private readonly dispatchQueue: DispatchWaiter[] = []

  constructor(hooks: SlotCoordinatorHooks) {
    this.hooks = hooks
    this.maxConcurrent = Math.max(1, hooks.maxConcurrent ?? 15)
  }

  setMaxConcurrent(maxConcurrent: number): void {
    if (!Number.isFinite(maxConcurrent) || maxConcurrent < 1) return
    this.maxConcurrent = Math.max(1, Math.min(15, Math.floor(maxConcurrent)))
    this.schedulePump()
  }

  snapshot(): SlotSnapshot {
    return {
      activeAccountId: this.activeAccountId,
      activeHolders: this.activeHolders,
      pendingSwitches: this.waiters.filter((w) => !w.settled).length,
      dispatchLocked: this.dispatchLocked,
      dispatchQueueLength: this.dispatchQueue.filter((w) => !w.settled).length,
    }
  }

  /** Acquire a ref-counted identity lease for `accountId`. */
  async acquireIdentity(opts: AcquireIdentityOptions): Promise<IdentityLease> {
    if (opts.signal?.aborted) {
      throw new GeminiAppSlotError('ABORTED', 'identity lease aborted before acquire')
    }

    if (this.canFastJoin(opts.accountId)) {
      return this.mintLease(opts.accountId)
    }

    return new Promise<IdentityLease>((resolve, reject) => {
      const waiter: PendingWaiter = {
        accountId: opts.accountId,
        ...(opts.proxyUrl !== undefined ? { proxyUrl: opts.proxyUrl } : {}),
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
        resolve,
        reject,
        settled: false,
        cleanup: () => undefined,
      }

      const timer = opts.timeoutMs !== undefined && opts.timeoutMs > 0
        ? setTimeout(() => {
            if (waiter.settled) return
            waiter.settled = true
            waiter.cleanup()
            this.removeWaiter(waiter)
            reject(new GeminiAppSlotError('SLOT_TIMEOUT', `timed out waiting for identity slot (${opts.accountId})`))
            this.schedulePump()
          }, opts.timeoutMs)
        : undefined
      timer?.unref?.()

      const onAbort = (): void => {
        if (waiter.settled) return
        waiter.settled = true
        waiter.cleanup()
        this.removeWaiter(waiter)
        reject(new GeminiAppSlotError('ABORTED', `aborted while waiting for identity slot (${opts.accountId})`))
        this.schedulePump()
      }

      waiter.cleanup = () => {
        if (timer !== undefined) clearTimeout(timer)
        opts.signal?.removeEventListener('abort', onAbort)
        const activeSwitch = this.switchingAccount
        if (
          activeSwitch &&
          activeSwitch.accountId === waiter.accountId &&
          !this.waiters.some((w) => !w.settled && w.accountId === waiter.accountId)
        ) {
          activeSwitch.controller.abort()
        }
      }
      opts.signal?.addEventListener('abort', onAbort, { once: true })

      this.waiters.push(waiter)
      this.schedulePump()
    })
  }

  /** Run a short-lived UI dispatch step under the FIFO dispatch mutex. */
  async withDispatchLock<T>(fn: () => Promise<T>, opts: DispatchLockOptions = {}): Promise<T> {
    const release = await this.acquireDispatchLock(opts)
    try {
      return await fn()
    } finally {
      release()
    }
  }

  private canFastJoin(accountId: string): boolean {
    if (this.switching) return false
    if (this.activeAccountId !== accountId) return false
    if (this.activeHolders >= this.maxConcurrent) return false
    // Respect pending cross-account barrier so switches are never starved.
    const hasCrossAccountBarrier = this.waiters.some((w) => !w.settled && w.accountId !== accountId)
    return !hasCrossAccountBarrier
  }

  private mintLease(accountId: string): IdentityLease {
    this.activeHolders += 1
    let released = false
    return {
      accountId,
      release: () => {
        if (released) return
        released = true
        this.activeHolders = Math.max(0, this.activeHolders - 1)
        this.schedulePump()
      },
    }
  }

  private removeWaiter(target: PendingWaiter): void {
    const idx = this.waiters.indexOf(target)
    if (idx >= 0) this.waiters.splice(idx, 1)
  }

  private schedulePump(): void {
    void this.pump()
  }

  private async pump(): Promise<void> {
    if (this.switching) return

    // Drain any waiters that match the already-installed identity when no
    // earlier cross-account waiter is ahead of them.
    while (this.waiters.length > 0) {
      const head = this.waiters[0]!
      if (head.settled) {
        this.waiters.shift()
        continue
      }
      if (this.activeAccountId === head.accountId) {
        if (this.activeHolders >= this.maxConcurrent) return
        this.waiters.shift()
        head.settled = true
        head.cleanup()
        head.resolve(this.mintLease(head.accountId))
        continue
      }
      break
    }

    const next = this.waiters.find((w) => !w.settled)
    if (!next) return
    if (this.activeHolders > 0) return

    this.switching = true
    const targetAccountId = next.accountId
    const targetProxyUrl = next.proxyUrl
    const switchController = new AbortController()
    this.switchingAccount = { accountId: targetAccountId, controller: switchController }
    try {
      if (this.hooks.onSwitchProxy) {
        await this.hooks.onSwitchProxy(targetProxyUrl, targetAccountId)
      }
      await this.hooks.onSwitchAccount(targetAccountId, switchController.signal)
      this.activeAccountId = targetAccountId
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
      this.rejectAllForAccount(targetAccountId, error)
      this.switching = false
      this.switchingAccount = null
      this.schedulePump()
      return
    }
    this.switching = false
    this.switchingAccount = null
    this.grantBatchForActiveAccount()
    this.schedulePump()
  }

  private grantBatchForActiveAccount(): void {
    if (this.activeAccountId === null) return
    for (let i = 0; i < this.waiters.length; ) {
      const waiter = this.waiters[i]!
      if (waiter.settled) {
        this.waiters.splice(i, 1)
        continue
      }
      if (waiter.accountId === this.activeAccountId && this.activeHolders < this.maxConcurrent) {
        this.waiters.splice(i, 1)
        waiter.settled = true
        waiter.cleanup()
        waiter.resolve(this.mintLease(waiter.accountId))
        continue
      }
      i += 1
    }
  }

  private rejectAllForAccount(accountId: string, error: Error): void {
    for (let i = 0; i < this.waiters.length; ) {
      const waiter = this.waiters[i]!
      if (waiter.accountId === accountId) {
        this.waiters.splice(i, 1)
        if (!waiter.settled) {
          waiter.settled = true
          waiter.cleanup()
          waiter.reject(error)
        }
        continue
      }
      i += 1
    }
  }

  private acquireDispatchLock(opts: DispatchLockOptions): Promise<() => void> {
    if (opts.signal?.aborted) {
      return Promise.reject(new GeminiAppSlotError('ABORTED', 'dispatch lock aborted before acquire'))
    }
    if (!this.dispatchLocked) {
      this.dispatchLocked = true
      return Promise.resolve(this.makeDispatchRelease())
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: DispatchWaiter = {
        resolve,
        reject,
        settled: false,
        cleanup: () => undefined,
      }
      const timer = opts.timeoutMs !== undefined && opts.timeoutMs > 0
        ? setTimeout(() => {
            if (waiter.settled) return
            waiter.settled = true
            waiter.cleanup()
            this.removeDispatchWaiter(waiter)
            reject(new GeminiAppSlotError('DISPATCH_TIMEOUT', 'timed out waiting for UI dispatch lock'))
          }, opts.timeoutMs)
        : undefined
      timer?.unref?.()

      const onAbort = (): void => {
        if (waiter.settled) return
        waiter.settled = true
        waiter.cleanup()
        this.removeDispatchWaiter(waiter)
        reject(new GeminiAppSlotError('ABORTED', 'aborted while waiting for UI dispatch lock'))
      }

      waiter.cleanup = () => {
        if (timer !== undefined) clearTimeout(timer)
        opts.signal?.removeEventListener('abort', onAbort)
      }
      opts.signal?.addEventListener('abort', onAbort, { once: true })
      this.dispatchQueue.push(waiter)
    })
  }

  private removeDispatchWaiter(target: DispatchWaiter): void {
    const idx = this.dispatchQueue.indexOf(target)
    if (idx >= 0) this.dispatchQueue.splice(idx, 1)
  }

  private makeDispatchRelease(): () => void {
    let done = false
    return () => {
      if (done) return
      done = true
      while (this.dispatchQueue.length > 0) {
        const next = this.dispatchQueue.shift()!
        if (next.settled) continue
        next.settled = true
        next.cleanup()
        next.resolve(this.makeDispatchRelease())
        return
      }
      this.dispatchLocked = false
    }
  }
}
