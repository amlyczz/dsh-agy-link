import type { AcpProcess } from './client.ts'
import type { AcpStdioMcpServer } from './session-ops.ts'

interface Claim {
  sid?: string
  revoke: () => void
}

interface SharedState {
  seen: Set<string>
  active: Set<Claim>
}

const shared = new WeakMap<AcpProcess, SharedState>()

// One set of listeners per child, even when many seats open at once.
function track(proc: AcpProcess): SharedState {
  const previous = shared.get(proc)
  if (previous) return previous
  const state: SharedState = { seen: new Set(), active: new Set() }
  const revoke = (sid?: string) => {
    for (const claim of state.active) if (!sid || sid === claim.sid) claim.revoke()
  }
  proc.on('session-closing', revoke)
  proc.on('session-closed', revoke)
  proc.once('closing', () => revoke())
  proc.once('exit', () => revoke())
  shared.set(proc, state)
  return state
}

export function hasSharedAttempt(proc: AcpProcess): boolean {
  return Boolean(shared.get(proc)?.active.size)
}

export function reachedRouteLimit(proc: AcpProcess, limit = 32): boolean {
  return (shared.get(proc)?.seen.size ?? 0) >= limit
}

export function configureRouteEnv(env: NodeJS.ProcessEnv, multiplex: boolean, step?: string): void {
  if (!multiplex && step) env.DSH_MCP_ROUTE = step
  else delete env.DSH_MCP_ROUTE
  if (multiplex) {
    delete env.DSH_MCP_SESSION
    delete env.DSH_MCP_SERVER_KEY
    delete env.DSH_AGY_ASK_SESSION
  }
}

/** Pin from acquisition through prompt completion, including session/new and
 * session/load where isBusy is still false. Authorization can end earlier. */
export function bindAttemptRoute(
  proc: AcpProcess, multiplex: boolean, servers: readonly AcpStdioMcpServer[] | undefined,
  step: string | undefined, bind: ((route: string, step: string) => () => void) | undefined,
  signal?: AbortSignal,
) {
  const route = multiplex
    ? servers?.[0]?.env.find(e => e.name === 'DSH_MCP_ROUTE')?.value
    : proc.processRoute
  const state = multiplex ? track(proc) : undefined
  if (state && route) state.seen.add(route)
  let unbind = route && step && route !== step ? bind?.(route, step) : undefined
  const revoke = () => {
    unbind?.()
    unbind = undefined
    signal?.removeEventListener('abort', revoke)
  }
  const claim: Claim = { revoke }
  state?.active.add(claim)
  if (state && signal) {
    if (signal.aborted) revoke()
    else signal.addEventListener('abort', revoke, { once: true })
  }
  return {
    opened: (sid: string) => { claim.sid = sid },
    revoke,
    release() {
      revoke()
      if (state?.active.delete(claim) && !state.active.size && state.seen.size) {
        // Recheck after the settlement handlers have installed background pins.
        setImmediate(() => { if (proc.isAlive() && !state.active.size) proc.emit('routes-idle') })
      }
    },
  }
}
