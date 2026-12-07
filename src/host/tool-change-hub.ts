// Tool-set change broadcast for the reverse MCP bridge (issue #257).
//
// `bridge.mjs` advertises MCP `tools.listChanged`, but the tool set is computed
// per DSH model step, so the client has to be told when it changes. The bridge
// process parks a `/tools/wait` request; this hub wakes every waiter on a bump
// and the script forwards `notifications/tools/list_changed`.
//
// Bounded on purpose: at most one parked response per agy process, a hard cap
// for misbehaving clients, a timeout, and abort support so a disconnected
// client cannot leave a response behind.
import type { IncomingMessage, ServerResponse } from 'node:http'

export const TOOL_WAITERS_MAX = 64
export const TOOL_WAIT_DEFAULT_MS = 20_000
export const TOOL_WAIT_MAX_MS = 25_000

export class ToolChangeHub {
  private epoch = 0
  private readonly waiters = new Set<() => void>()

  /** Monotonic counter; clients compare it instead of the tool payload. */
  current(): number {
    return this.epoch
  }

  /** Announce a potential tool-set change and release every parked waiter. */
  noteChanged(): void {
    this.epoch += 1
    const waiters = [...this.waiters]
    this.waiters.clear()
    for (const wake of waiters) wake()
  }

  /** Release every waiter without changing the epoch (bridge shutdown). */
  releaseAll(): void {
    const waiters = [...this.waiters]
    this.waiters.clear()
    for (const wake of waiters) wake()
  }

  /**
   * Resolve when the epoch differs from `wanted`, the timeout elapses, or the
   * caller aborts. Returns the epoch observed at resolution time.
   */
  async waitForChange(wanted: number, timeoutMs: number, signal: AbortSignal): Promise<number> {
    if (wanted !== this.epoch || this.waiters.size >= TOOL_WAITERS_MAX || signal.aborted) return this.epoch
    await new Promise<void>((resolve) => {
      let settled = false
      let timer: NodeJS.Timeout | null = null
      const done = (): void => {
        if (settled) return
        settled = true
        if (timer !== null) clearTimeout(timer)
        this.waiters.delete(done)
        signal.removeEventListener('abort', done)
        resolve()
      }
      timer = setTimeout(done, Math.min(TOOL_WAIT_MAX_MS, Math.max(0, timeoutMs)))
      timer.unref?.()
      this.waiters.add(done)
      signal.addEventListener('abort', done, { once: true })
    })
    return this.epoch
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
  if (parsedUrl.pathname === '/tools/version') {
    sendJson(res, 200, { epoch: hub.current() })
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
    const epoch = await hub.waitForChange(wanted, timeoutMs, abort.signal)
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
): Promise<void> {
  const epoch = hub.current()
  const abort = new AbortController()
  const abortOnClose = (): void => abort.abort()
  res.once('close', abortOnClose)
  try {
    await hub.waitForChange(epoch, timeoutMs, abort.signal)
  } finally {
    res.off('close', abortOnClose)
  }
}

/**
 * Dynamic per-turn alias table mapping a long-lived ACP process's fixed
 * `DSH_MCP_ROUTE` token to the active step's route token. Binding wakes
 * `/tools/wait` waiters; unbinding restores `no-step-binding` / `403` isolation
 * without broadcasting an empty-tool churn event.
 */
export function createProcessRouteAliases(noteChanged: () => void): {
  bind: (processRoute: string, stepRoute: string) => () => void
  resolve: (rawRoute: string) => string
  clear: () => void
} {
  const aliases = new Map<string, string>()
  return {
    bind(processRoute: string, stepRoute: string): () => void {
      if (!processRoute || !stepRoute) return () => {}
      aliases.set(processRoute, stepRoute)
      noteChanged()
      let released = false
      return () => {
        if (released) return
        released = true
        if (aliases.get(processRoute) === stepRoute) aliases.delete(processRoute)
      }
    },
    resolve: (rawRoute: string): string => aliases.get(rawRoute) ?? rawRoute,
    clear: (): void => { aliases.clear() },
  }
}
