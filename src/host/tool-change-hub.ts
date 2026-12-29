// Tool-set change broadcast for the reverse MCP bridge (issue #257).
//
// `bridge.mjs` advertises MCP `tools.listChanged`, but the tool set is computed
// per DSH model step, so the client has to be told when it changes. The bridge
// process parks a `/tools/wait` request on its route. A catalog change wakes
// just that route, while config and capability changes wake all routes.
//
// Bounded on purpose: at most one parked response per agy process, a hard cap
// for misbehaving clients, a timeout, and abort support so a disconnected
// client cannot leave a response behind.
import type { IncomingMessage, ServerResponse } from 'node:http'

export const TOOL_WAITERS_MAX = 512
const TOOL_WAITERS_PER_ROUTE = 8
export const TOOL_ROUTE_EPOCHS_MAX = 2 * TOOL_WAITERS_MAX
export const TOOL_WAIT_DEFAULT_MS = 20_000
export const TOOL_WAIT_MAX_MS = 25_000

export class ToolChangeHub {
  private epoch = 0
  private globalEpoch = 0
  private evictedEpoch = 0
  private readonly routeEpochs = new Map<string, number>()
  private readonly routeWaiters = new Map<string, Set<() => void>>()
  private waiterCount = 0

  /** Monotonic counter; clients compare it instead of the tool payload. */
  current(route = ''): number {
    if (route === '') return this.globalEpoch
    const epoch = this.routeEpochs.get(route)
    if (epoch !== undefined) {
      this.routeEpochs.delete(route)
      this.routeEpochs.set(route, epoch)
    }
    return Math.max(this.globalEpoch, epoch ?? this.evictedEpoch)
  }

  private rememberRouteEpoch(route: string, epoch: number): void {
    this.routeEpochs.delete(route)
    this.routeEpochs.set(route, epoch)
    if (this.routeEpochs.size <= TOOL_ROUTE_EPOCHS_MAX) return
    for (const idle of this.routeEpochs.keys()) {
      if (this.routeWaiters.has(idle)) continue
      this.routeEpochs.delete(idle)
      // A client holding an evicted epoch must see a newer cursor and reconcile.
      this.evictedEpoch = ++this.epoch
      break
    }
  }

  noteChanged(route = ''): void {
    if (route === '') {
      this.globalEpoch = ++this.epoch
      this.releaseAll()
      return
    }
    this.rememberRouteEpoch(route, ++this.epoch)
    for (const wake of this.routeWaiters.get(route) ?? []) wake()
  }

  /** Release every waiter without changing the epoch (bridge shutdown). */
  releaseAll(): void {
    for (const waiters of this.routeWaiters.values()) {
      for (const wake of waiters) wake()
    }
  }

  /**
   * Resolve when the epoch differs from `wanted`, the timeout elapses, or the
   * caller aborts. Returns the epoch observed at resolution time.
   */
  async waitForChange(wanted: number, timeoutMs: number, signal: AbortSignal, route = ''): Promise<number> {
    const current = this.current(route)
    const existing = this.routeWaiters.get(route)
    if (wanted !== current || this.waiterCount >= TOOL_WAITERS_MAX || signal.aborted ||
      (existing?.size ?? 0) >= TOOL_WAITERS_PER_ROUTE) return current
    const waiters = existing ?? new Set<() => void>()
    this.routeWaiters.set(route, waiters)
    if (route !== '' && !this.routeEpochs.has(route)) this.rememberRouteEpoch(route, current)
    await new Promise<void>((resolve) => {
      let settled = false
      let timer: NodeJS.Timeout | null = null
      const done = (): void => {
        if (settled) return
        settled = true
        if (timer !== null) clearTimeout(timer)
        waiters.delete(done)
        this.waiterCount -= 1
        if (waiters.size === 0) this.routeWaiters.delete(route)
        signal.removeEventListener('abort', done)
        resolve()
      }
      timer = setTimeout(done, Math.min(TOOL_WAIT_MAX_MS, Math.max(0, timeoutMs)))
      timer.unref?.()
      waiters.add(done)
      this.waiterCount += 1
      signal.addEventListener('abort', done, { once: true })
    })
    return this.current(route)
  }
}

/** Handle `/tools/version` and `/tools/wait` HTTP endpoints; returns true when handled. */
export async function handleToolChangeRoute(
  hub: ToolChangeHub,
  req: IncomingMessage,
  res: ServerResponse,
  parsedUrl: URL,
  sendJson: (res: ServerResponse, status: number, body: unknown) => void,
): Promise<boolean> {
  if (req.method !== 'GET' && req.method !== 'POST') return false
  const route = String(req.headers['x-dsh-route'] ?? '')
  if (parsedUrl.pathname === '/tools/version') {
    sendJson(res, 200, { epoch: hub.current(route) })
    return true
  }
  if (parsedUrl.pathname === '/tools/wait') {
    const wantedRaw = Number(parsedUrl.searchParams.get('epoch') ?? '-1')
    const wanted = Number.isFinite(wantedRaw) ? Math.floor(wantedRaw) : -1
    const timeoutRaw = Number(parsedUrl.searchParams.get('timeoutMs') ?? String(TOOL_WAIT_DEFAULT_MS))
    const timeoutMs = Number.isFinite(timeoutRaw) ? Math.floor(timeoutRaw) : TOOL_WAIT_DEFAULT_MS
    const abort = new AbortController()
    const onClose = (): void => abort.abort()
    res.once('close', onClose)
    const epoch = await hub.waitForChange(wanted, timeoutMs, abort.signal, route)
    res.off('close', onClose)
    if (!res.writableEnded && !res.destroyed) sendJson(res, 200, { epoch })
    return true
  }
  return false
}

/**
 * Park a request until the tool set changes, aborting if the client goes away.
 * Used by `/call` when a parallel sibling lands in DSH 0.2.2's dispose window
 * (issue #291).
 */
export async function waitForToolChange(
  hub: ToolChangeHub,
  res: ServerResponse,
  timeoutMs: number,
  route = '',
  pending?: () => boolean,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  const abort = new AbortController()
  const abortOnClose = (): void => abort.abort()
  res.once('close', abortOnClose)
  try {
    do {
      if (pending && !pending()) break
      const epoch = hub.current(route)
      const remaining = deadline - Date.now()
      if (remaining <= 0 || res.destroyed || abort.signal.aborted) break
      // With a `pending` guard, re-check it on bounded slices so an expired grant()
      // never parks the full timeout even if no epoch notification accompanies it.
      const slice = pending ? Math.min(remaining, 500) : remaining
      const started = Date.now()
      if (await hub.waitForChange(epoch, slice, abort.signal, route) === epoch) {
        if (!pending || abort.signal.aborted || Date.now() >= deadline) break
        if (Date.now() - started < Math.max(0, slice - 20)) {
          // Capacity-capped early return without a timer: back off to avoid a microtask spin.
          await new Promise<void>((resolvePromise) => {
            const timer = setTimeout(resolvePromise, 50)
            timer.unref?.()
          })
        }
      }
    } while (pending && !abort.signal.aborted)
  } finally {
    res.off('close', abortOnClose)
  }
}

/**
 * Dynamic per-turn alias table mapping a long-lived ACP process's fixed
 * `DSH_MCP_ROUTE` token to the active step's route token. Binding wakes
 * `/tools/wait` waiters; unbinding restores `no-step-binding` / `403` isolation
 * and wakes pending ACP requests so they can reject a revoked grant.
 */
export function createProcessRouteAliases(noteChanged: (route: string) => void): {
  bind: (processRoute: string, stepRoute: string, valid?: () => boolean) => () => void
  resolve: (rawRoute: string) => string
  capture: (rawRoute: string) => () => string | undefined
  targetsFor: (route: string) => string[]
  clear: () => void
} {
  const aliases = new Map<string, { stepRoute: string; valid?: () => boolean }>()
  return {
    bind(processRoute: string, stepRoute: string, valid?: () => boolean): () => void {
      if (!processRoute || !stepRoute) return () => {}
      const binding = { stepRoute, valid }
      aliases.set(processRoute, binding)
      noteChanged(processRoute)
      return () => {
        if (aliases.get(processRoute) !== binding) return
        aliases.delete(processRoute)
        if (processRoute.startsWith('acp:')) noteChanged(processRoute)
      }
    },
    resolve: (rawRoute: string): string => aliases.get(rawRoute)?.stepRoute ?? rawRoute,
    // A request arriving during a gap cannot borrow the next step's grant.
    // Compare binding identity even if two steps reuse the same owner token.
    capture(rawRoute) {
      const current = aliases.get(rawRoute)
      return () => current && aliases.get(rawRoute) === current && current.valid?.() !== false ? current.stepRoute : undefined
    },
    targetsFor: route => {
      const stepRoute = aliases.get(route)?.stepRoute ?? route
      const targets = [route]
      for (const [alias, binding] of aliases) {
        if (alias !== route && binding.stepRoute === stepRoute) targets.push(alias)
      }
      return targets
    },
    clear: (): void => { aliases.clear() },
  }
}
