// Pure egress- & instance-partitioned concurrency coordinator for media runs.
//
// Anti-ban & UI-isolation invariants:
// 1. Same effective egress (same proxy URL or `direct`): strictly serialized
//    across accounts with an optional start stagger so multiple accounts on one
//    IP never burst simultaneously.
// 2. Same desktop instance (`profileDir` / `workerEndpoint` / `default`):
//    strictly serialized for UI-driven Chat media operations so threads never
//    fight over the single active desktop window.
// 3. Distinct egress AND distinct physical instance (e.g. Windows multi-profile
//    accounts with separate proxies or remote workers): TRUE parallel execution!

export interface EgressLeaseTarget {
  readonly egressKey: string
  readonly instanceKey: string
  readonly staggerMs?: number
  readonly signal?: AbortSignal
}

export function normalizeEgressKey(proxyUrl?: string, fallbackProxy?: string): string {
  const effective = (proxyUrl ?? '').trim() || (fallbackProxy ?? '').trim()
  if (!effective) return 'direct'
  try {
    const parsed = new URL(effective)
    return `${parsed.protocol}//${parsed.hostname.toLowerCase()}:${parsed.port || (parsed.protocol === 'https:' ? '443' : '80')}`
  } catch (err) {
    void err
    return effective.toLowerCase()
  }
}

export function instanceKeyForGeminiApp(account: {
  readonly driverKind: string
  readonly profileDir?: string
  readonly workerEndpoint?: string
}): string {
  if (account.workerEndpoint && account.workerEndpoint.trim() !== '') {
    return `worker:${account.workerEndpoint.trim().toLowerCase()}`
  }
  if (account.profileDir && account.profileDir.trim() !== '') {
    return `profile:${account.profileDir.trim().replace(/[\\/]+$/, '').toLowerCase()}`
  }
  return `local:${account.driverKind}:default`
}

interface QueueWaiter {
  resolve: (release: () => void) => void
  reject: (err: Error) => void
  settled: boolean
  cleanup: () => void
}

class KeyedMutex {
  private readonly locked = new Set<string>()
  private readonly queues = new Map<string, QueueWaiter[]>()

  acquire(key: string, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(new Error('ABORTED: cancelled while waiting for concurrency lock'))
    }
    if (!this.locked.has(key)) {
      this.locked.add(key)
      return Promise.resolve(this.makeRelease(key))
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: QueueWaiter = {
        resolve,
        reject,
        settled: false,
        cleanup: () => undefined,
      }
      const onAbort = (): void => {
        if (waiter.settled) return
        waiter.settled = true
        waiter.cleanup()
        const q = this.queues.get(key)
        if (q) {
          const idx = q.indexOf(waiter)
          if (idx >= 0) q.splice(idx, 1)
          if (q.length === 0) this.queues.delete(key)
        }
        reject(new Error('ABORTED: cancelled while waiting for concurrency lock'))
      }
      waiter.cleanup = () => {
        signal?.removeEventListener('abort', onAbort)
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      const q = this.queues.get(key) ?? []
      q.push(waiter)
      this.queues.set(key, q)
    })
  }

  activeCount(): number {
    return this.locked.size
  }

  private makeRelease(key: string): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      const q = this.queues.get(key)
      while (q && q.length > 0) {
        const next = q.shift()!
        if (next.settled) continue
        next.settled = true
        next.cleanup()
        if (q.length === 0) this.queues.delete(key)
        next.resolve(this.makeRelease(key))
        return
      }
      this.queues.delete(key)
      this.locked.delete(key)
    }
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  if (signal?.aborted) return Promise.reject(new Error('ABORTED: cancelled during egress stagger'))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error('ABORTED: cancelled during egress stagger'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Coordinates two orthogonal lock dimensions (`egress` and `instance`) in a
 * deterministic canonical key order to guarantee deadlock freedom.
 */
export class EgressConcurrencyCoordinator {
  private readonly mutex = new KeyedMutex()
  private readonly lastEgressStartAt = new Map<string, number>()
  private readonly now: () => number

  constructor(now: () => number = () => Date.now()) {
    this.now = now
  }

  async run<T>(target: EgressLeaseTarget, fn: () => Promise<T>): Promise<T> {
    const keys = [
      `egress:${target.egressKey}`,
      `instance:${target.instanceKey}`,
    ].sort()
    const releases: Array<() => void> = []
    try {
      for (const key of keys) {
        releases.push(await this.mutex.acquire(key, target.signal))
      }
      const stagger = target.staggerMs ?? 0
      if (stagger > 0) {
        const prev = this.lastEgressStartAt.get(target.egressKey) ?? 0
        const waitMs = prev > 0 ? Math.max(0, prev + stagger - this.now()) : 0
        if (waitMs > 0) await sleepAbortable(waitMs, target.signal)
      }
      this.lastEgressStartAt.set(target.egressKey, this.now())
      return await fn()
    } finally {
      for (let i = releases.length - 1; i >= 0; i--) {
        releases[i]!()
      }
    }
  }

  activeLockCount(): number {
    return this.mutex.activeCount()
  }
}
