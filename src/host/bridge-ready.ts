// Leak-free startup readiness gate for the loopback MCP bridge.
//
// Each timed-out or aborted waiter unsubscribes itself from the internal Set
// immediately rather than chaining `.then()` onto a potentially immortal
// startup promise, so slow/hung startup never accumulates dangling reactions.

export const DEFAULT_BRIDGE_READY_TIMEOUT_MS = 5_000

export interface BridgeReadyGate {
  /**
   * Wait until `settle()` fires, `timeoutMs` elapses, or `signal` aborts.
   * Resolves `true` if settled in time, `false` on timeout or abort.
   */
  wait(timeoutMs?: number, signal?: AbortSignal): Promise<boolean>
  /** Mark startup finished (success, error, or teardown) and wake all waiters. */
  settle(): void
  /** Number of currently waiting callers (drops to 0 on timeout/abort/settle). */
  readonly waiterCount: number
}

export function createBridgeReadyGate(): BridgeReadyGate {
  let settled = false
  const waiters = new Set<() => void>()

  return {
    wait(timeoutMs = DEFAULT_BRIDGE_READY_TIMEOUT_MS, signal?: AbortSignal): Promise<boolean> {
      if (settled) return Promise.resolve(true)
      if (signal?.aborted) return Promise.resolve(false)
      return new Promise<boolean>((resolve) => {
        let done = false
        const finish = (ok: boolean) => {
          if (done) return
          done = true
          waiters.delete(onSettle)
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          resolve(ok)
        }
        const onSettle = () => finish(true)
        const onAbort = () => finish(false)
        waiters.add(onSettle)
        const timer = setTimeout(() => finish(false), timeoutMs)
        timer.unref?.()
        signal?.addEventListener('abort', onAbort, { once: true })
      })
    },

    settle(): void {
      if (settled) return
      settled = true
      for (const wake of [...waiters]) wake()
      waiters.clear()
    },

    get waiterCount(): number {
      return waiters.size
    },
  }
}
