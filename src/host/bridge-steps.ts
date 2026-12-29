import type { BridgeLease } from '../common/protocol.ts'
import { randomBytes } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { drainPtcQueue, resolveStepSchemas, type PtcToolsServiceView } from './mcp-ptc.ts'

export type StepSchemas = NonNullable<GenerateOptions['tools']>
export interface StepToolSet {
  view(scope?: unknown): ReadonlyMap<string, unknown>
}
/**
 * DSH 0.2.3's step-owned tool selection. `system-prompt/assemble` used to hand
 * the adapter a `ResolvedToolSet` (`toolSet`); 0.2.3 replaced it with a
 * `ToolStep` (`toolStep`) whose admitted entries are `declarations`.
 */
export interface StepToolSelection {
  readonly agent?: object
  declares?(entry: { name: string }): boolean
  readonly declarations: readonly { name: string }[]
}
interface AssemblyStep {
  agent: { session: { id: string } }
  signal: AbortSignal
  toolSet: StepToolSet
  /** Present on 0.2.3+; forwarded so `tools.execute` admits the exact step. */
  toolStep?: StepToolSelection
  /**
   * The admitted tool names, sorted, snapshotted while the set is still open.
   * DSH 0.2.2 disposes its `ResolvedToolSet` at `step/end`, so comparing the
   * objects (or calling `view()`) later cannot tell "same step tools" from
   * "closed set" (issue #282). Optional only for hand-built test doubles;
   * `capture()` always fills it.
   */
  admittedNames?: readonly string[]
}
export interface BridgeStep extends AssemblyStep {
  /** Assembly lifetime across agy_tool cuts. The execution signal is step-local. */
  readonly turnSignal?: AbortSignal
  schemas: StepSchemas
  /** Re-enter the host driver's initiator scope for this validated live step. */
  runInInitiator?: <T>(fn: () => T) => T
  /**
   * Permission to start NEW tool dispatches on this step. Independent of the
   * cross-step AGY run lease (`active`/`turnSignal`/`hold`): a held route keeps
   * `resolve()` alive while its step's dispatch permit is already closed, so a
   * closed step never runs a newly dequeued call. Absent on hand-built test
   * doubles, which are treated as open for backward compatibility.
   */
  dispatch?: StepDispatchPermit
}

export interface StepDispatchPermit {
  open: boolean
}

/** Dispatch view: only an explicitly closed managed step refuses new calls. */
export function isStepDispatchOpen(step: { dispatch?: StepDispatchPermit } | undefined): boolean {
  return step?.dispatch?.open !== false
}

/** A disposed set can temporarily hide the step. Never transfer a grant to
 * another turn, even when the host reuses the account's route token. */
export interface TurnOwner {
  readonly agent: BridgeStep['agent']
  readonly turnSignal?: AbortSignal
  readonly valid?: () => boolean
}
export function captureTurn(resolve: () => BridgeStep | undefined, owner: TurnOwner | undefined = resolve()): () => boolean {
  if (!owner) return () => false
  const { agent, turnSignal } = owner
  let valid = true
  return () => {
    if (!valid || turnSignal?.aborted || owner.valid?.() === false) return false
    const current = resolve()
    if (current && (current.agent !== agent || (turnSignal && current.turnSignal !== turnSignal))) valid = false
    return valid
  }
}

/**
 * Normalise the host's step-owned tool selection across DSH versions.
 *
 * Requiring only `toolSet` meant `capture` silently did nothing on 0.2.3, so no
 * step was ever minted, agy never received `DSH_MCP_ROUTE`, and `/tools`
 * answered an empty list forever (issue #260).
 */
function stepToolsOf(context: {
  agent?: { session: { id: string } }
  toolSet?: StepToolSet
  toolStep?: StepToolSelection
}): { toolSet: StepToolSet; toolStep?: StepToolSelection; admittedNames: readonly string[] } | undefined {
  const declared = context.toolStep
  const toolStep = declared && Array.isArray(declared.declarations) ? declared : undefined
  const agent = context.agent
  if (toolStep?.agent && toolStep.agent !== agent) return undefined
  // A transitional host may carry both; keep the 0.2.2 view and still forward
  // the 0.2.3 selection rather than silently dropping one of them.
  if (context.toolSet) {
    return {
      toolSet: context.toolSet,
      ...(toolStep ? { toolStep } : {}),
      admittedNames: admittedNamesOf(context.toolSet, agent, toolStep),
    }
  }
  if (!toolStep) return undefined
  return {
    toolStep,
    admittedNames: toolStep.declarations.map((definition) => definition.name).sort(),
    toolSet: {
      // 0.2.2 never admits another scope; keep that boundary when adapting.
      view: (scope?: unknown) => new Map(
        scope !== undefined && scope !== agent
          ? []
          : toolStep.declarations.map((definition) => [definition.name, definition] as const),
      ),
    },
  }
}

/** Snapshot the admitted names while the set is open; a closed set reads as empty. */
function admittedNamesOf(
  toolSet: StepToolSet,
  agent: { session: { id: string } } | undefined,
  toolStep: StepToolSelection | undefined,
): readonly string[] {
  if (toolStep) return toolStep.declarations.map((definition) => definition.name).sort()
  if (agent === undefined) return []
  try {
    return [...toolSet.view(agent).keys()].sort()
  } catch {
    return []
  }
}

/**
 * Compare two captured tool selections without mistaking a freshly wrapped
 * DSH 0.2.3 `toolStep` adapter object for a real tool-set change.
 */
function sameAdmittedTools(
  prev: AssemblyStep | undefined,
  next: { toolSet: StepToolSet; toolStep?: StepToolSelection; admittedNames?: readonly string[] },
): boolean {
  if (!prev) return false
  if (next.toolStep?.declares && prev.toolStep) {
    const current = next.toolStep
    return current.declarations.length === prev.toolStep.declarations.length &&
      prev.toolStep.declarations.every(entry => current.declares?.(entry))
  }
  if (prev.toolSet === next.toolSet) return true
  // Names, not object identity: DSH 0.2.2 hands a fresh ResolvedToolSet on every
  // step, and 0.2.3 re-wraps its toolStep (issue #282/#277).
  return sameNames(prev.admittedNames ?? [], next.admittedNames ?? [])
}

function sameNames(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((name, idx) => name === b[idx])
}

interface LeaseEntry {
  readonly stop: AbortController
  readonly signal: AbortSignal
  held: boolean
  /** A later step took this lease over; it must not drain or abort the queue. */
  handedOff?: boolean
  /** `keepStepAlive` leaves the superseded step's execution signal intact. */
  readonly release: (opts?: { keepStepAlive?: boolean }) => void
}

/** True when the step's tool set has already been disposed by the host. */
export function isStepDisposed(step: { toolSet: StepToolSet; agent: unknown } | undefined): boolean {
  if (step === undefined) return false
  try {
    return step.toolSet.view(step.agent).size === 0
  } catch {
    return true
  }
}

// The host owns the admitted set. Only an active generation may borrow it.
export class BridgeSteps {
  private readonly assemblies = new WeakMap<object, AssemblyStep>()
  private readonly owners = new WeakMap<object, { key: string; token: string; turnSignal: AbortSignal }>()
  private readonly leases = new WeakMap<object, LeaseEntry>()
  private readonly active = new Map<string, BridgeStep & { stop: AbortController }>()

  private revoke(token: string): void {
    const step = this.active.get(token)
    if (step) {
      this.pauseDispatch(step)
      step.stop.abort()
    }
    this.active.delete(token)
  }

  /** Stop NEW dispatches at once; the run lease / execution signal stay untouched. */
  private pauseDispatch(step: { dispatch?: StepDispatchPermit } | undefined): void {
    if (step) step.dispatch = { open: false }
  }

  private pauseActiveDispatch(agent: object): void {
    const token = this.owners.get(agent)?.token
    this.pauseDispatch(token === undefined ? undefined : this.active.get(token))
  }

  capture(context: Partial<AssemblyStep>): void {
    const { agent, signal } = context
    const tools = stepToolsOf(context)
    if (agent && signal && tools) {
      const prevAssembly = this.assemblies.get(agent)
      const previous = this.owners.get(agent)
      if (previous && (prevAssembly?.signal !== signal || !sameAdmittedTools(prevAssembly, tools))) {
        this.revoke(previous.token)
      }
      this.assemblies.set(agent, { agent, signal, ...tools })
    }
  }

  enter(
    agent: object | undefined,
    options: Pick<GenerateOptions, 'tools' | 'signal'> & { sessionId?: string; purpose?: string; pinTurn?: boolean },
    runInInitiator?: <T>(fn: () => T) => T,
    onChange?: (route?: string) => void,
  ) {
    const assembly = agent && this.assemblies.get(agent)
    if (!agent || !assembly || assembly.signal.aborted || !options.signal ||
      options.signal !== assembly.signal || String(options.sessionId) !== String(assembly.agent.session.id) ||
      (options.purpose && options.purpose !== 'chat')) return
    const prevLease = this.leases.get(agent)
    this.pauseActiveDispatch(agent)
    // Preserve a held continuation lease until this step atomically binds or
    // exits, eliminating the `no-step-binding` window during `agy_tool` replay.
    let handoff: LeaseEntry | undefined
    if (prevLease) {
      if (prevLease.held && !prevLease.stop.signal.aborted && prevLease.signal === assembly.signal) {
        handoff = prevLease
        prevLease.handedOff = true
      } else {
        prevLease.release()
      }
    }
    const stop = new AbortController()
    const signal = AbortSignal.any([assembly.signal, stop.signal])
    const pinTurn = options.pinTurn === true
    const step: BridgeStep & { stop: AbortController } = {
      ...assembly, turnSignal: assembly.signal, schemas: options.tools ?? [], signal, stop,
      ...(runInInitiator ? { runInInitiator: <T>(fn: () => T): T => (signal.aborted ? fn() : runInInitiator(fn)) } : {}),
    }
    let token: string | undefined
    let heldUntil: Promise<void> | undefined
    let released = false
    const releaseHandoff = (keepStepAlive = false) => {
      if (!handoff) return
      const prev = handoff
      handoff = undefined
      prev.release({ keepStepAlive })
    }
    const release = (opts?: { keepStepAlive?: boolean }) => {
      if (released) return
      released = true
      this.pauseDispatch(step)
      assembly.signal.removeEventListener('abort', onTurnAbort)
      const wasActive = token !== undefined && this.active.get(token) === step
      // A clean continuation handoff hands in-flight calls to `assembly.signal`
      // instead of killing them (issue #282); every other release still aborts.
      if (opts?.keepStepAlive !== true) stop.abort()
      if (wasActive && token !== undefined) this.revoke(token)
      releaseHandoff()
      if (wasActive) onChange?.(token)
    }
    const onTurnAbort = () => release()
    const entry: LeaseEntry = { stop, signal: assembly.signal, held: false, release }
    this.leases.set(agent, entry)
    assembly.signal.addEventListener('abort', onTurnAbort, { once: true })
    const hold = (until: Promise<void>) => {
      if (token === undefined || released || stop.signal.aborted || assembly.signal.aborted) return
      heldUntil = until
      entry.held = true
    }
    const close = (): boolean => {
      this.pauseDispatch(step)
      if (released) return true
      if (entry.handedOff === true) return false
      if (heldUntil === undefined || assembly.signal.aborted || this.leases.get(agent) !== entry) {
        release()
        return true
      }
      const pending = heldUntil
      heldUntil = undefined
      void pending.finally(() => {
        release()
      })
      return false
    }
    const bind = (key: string) => {
      step.signal.throwIfAborted()
      if (this.assemblies.get(agent) !== assembly) throw new Error('The host step has ended')
      if (this.leases.get(agent) !== entry) throw new Error('The host step has been superseded')
      let owner = this.owners.get(agent)
      // A bare (non-ACP) route keyed only by account must not lend its token to
      // a different turn of the same agent: a call queued in the old turn would
      // otherwise resolve the new turn's step after dequeue. Pin the turn signal
      // so each turn mints a fresh token while a same-turn step handoff keeps it.
      if (!owner || owner.key !== key || (pinTurn && owner.turnSignal !== assembly.signal)) {
        if (owner) this.revoke(owner.token)
        owner = { key, token: randomBytes(32).toString('hex'), turnSignal: assembly.signal }
        this.owners.set(agent, owner)
      }
      token = owner.token
      const prevActive = this.active.get(token)
      if (prevActive && prevActive !== step) this.pauseDispatch(prevActive)
      // Install the new step before releasing the handed-off lease so a
      // concurrent /tools or /call request never observes an unbound gap.
      this.active.set(token, step)
      // Abort the superseded step only when the admitted set really narrowed:
      // `prevActive.stop` also drives in-flight `/call` execution signals, so a
      // clean continuation handoff must let those calls finish (issue #282).
      if (prevActive && prevActive !== step && !sameAdmittedTools(prevActive, step)) {
        prevActive.stop.abort()
      }
      releaseHandoff(true)
      onChange?.(token)
      return token
    }
    // Identity survives a disposed or released step inside the same turn, but never
    // turn abort, a new assembly signal or a replacement route token (issue #464).
    const owner = (): TurnOwner => {
      const route = token
      if (!route || released) throw new Error('Bridge lease is not bound')
      return Object.freeze({ agent: assembly.agent, turnSignal: assembly.signal, valid: () =>
        !assembly.signal.aborted && this.assemblies.get(agent)?.signal === assembly.signal &&
        this.owners.get(agent)?.token === route })
    }
    return { bind, hold, close, owner, drain: () => drainPtcQueue(agent, 3_000), resume: () => {
      const owner = this.owners.get(agent)
      if (owner) bind(owner.key)
    } }
  }

  resolve(token: string): BridgeStep | undefined {
    const step = this.active.get(token)
    if (!step || step.signal.aborted) return undefined
    // DSH 0.2.2 disposes the step's ResolvedToolSet at `step/end`, ~tens of ms
    // before the next `preStep` captures a fresh one. Reporting the disposed
    // step would serve a `run_code`-only toolbox WITHOUT `no-step-binding`, so
    // `bridge.mjs` would skip `/tools/wait` and reject the call (issue #282).
    // Check the live view regardless of 0.2.3's `toolStep`: some hosts carry
    // both, and the disposable one wins for dispatch (issue #297).
    if ((step.admittedNames?.length ?? 0) > 0) {
      try {
        if (step.toolSet.view(step.agent).size === 0) return undefined
      } catch {
        return undefined
      }
    }
    return step
  }

  /**
   * Dispatch view of a route: the cross-step run lease must still be bound AND
   * the bound step must still permit new tool dispatches. `resolve()` stays the
   * run-lease view used for turn ownership and replay-continuity checks.
   */
  resolveDispatch(token: string): BridgeStep | undefined {
    const step = this.resolve(token)
    return step && isStepDispatchOpen(step) ? step : undefined
  }

  /** Use the same step projection for prompt routing and reverse MCP. */
  routingTools(agent: object, schemas: StepSchemas, svc?: PtcToolsServiceView): StepSchemas {
    const assembly = this.assemblies.get(agent)
    return assembly ? resolveStepSchemas({ ...assembly, schemas }, svc) : []
  }
}

export function observeBridgeAssemblies(ctx: Context, steps: BridgeSteps, enabled: () => boolean): void {
  // Older SDKs do not declare the 0.2.2 assembly overload.
  const events = ctx as unknown as { on(event: 'system-prompt/assemble',
    fn: (presentation: unknown, context: Partial<AssemblyStep>, next: () => Promise<unknown>) => Promise<unknown>): void }
  events.on('system-prompt/assemble', async (_presentation, context, next) => {
    if (enabled()) steps.capture(context)
    return next()
  })
}

type AgentsWithInitiator = {
  get(id: unknown): object | undefined
  currentInitiator?(): unknown
  withInitiator?<T>(agent: unknown, operation: () => T): T
}

/**
 * The boundary re-entry for a bridge step, or undefined when one must not be
 * minted.
 *
 * DSH's contract is explicit: `withInitiator` grants nothing by itself
 * ("presence is neither liveness proof nor authorization"), and a wire receiver
 * may establish the boundary only after identifying the caller and resolving
 * the exact live Agent. This is that resolution, done once where the step is
 * created (inside the driver's own scope) and re-checked on every entry (the
 * agent may be gone by the time the call arrives).
 *
 * Both reads are defensive: `currentInitiator()` and `get()` throw once the
 * agents service is disposed, and a boundary we cannot verify must not be
 * established — the step is still issued, and the call simply behaves as it
 * did before this boundary existed.
 */
function boundaryFor<T>(agents: AgentsWithInitiator | undefined, agent: object, sessionId: unknown): (<R>(fn: () => R) => R) | undefined {
  if (agents === undefined || typeof agents.withInitiator !== 'function') return undefined
  if (typeof agents.currentInitiator === 'function') {
    try {
      if (agents.currentInitiator() !== agent) return undefined
    } catch {
      return undefined
    }
  }
  const stillTheSameLiveAgent = (): boolean => {
    try {
      return agents.get(sessionId) === agent
    } catch {
      return false
    }
  }
  // Method-call form: the service keeps its own `this` (it delegates internally).
  return <R>(fn: () => R): R => (stillTheSameLiveAgent() ? agents.withInitiator!(agent, fn) : fn())
}

export function enterHostStep(
  ctx: Context,
  steps: BridgeSteps,
  options: Parameters<BridgeSteps['enter']>[1],
  serverName = '',
  onChange?: (route?: string) => void,
) {
  if (!options.sessionId) return
  const agents = ctx.get('agents') as AgentsWithInitiator | undefined
  const agent = agents?.get(options.sessionId)
  // Only re-enter DSH's initiator AsyncLocalStorage boundary for calls backed by
  // a live capability token captured inside the agent's own active driver.
  const runInInitiator = agent !== undefined ? boundaryFor(agents, agent, options.sessionId) : undefined
  const lease = steps.enter(agent, options, runInInitiator, onChange)
  if (!lease) return
  const bridgeTools = agent && options.tools
    ? steps.routingTools(agent, options.tools, ctx.get('tools') as PtcToolsServiceView | undefined)
    : undefined
  return { ...lease, serverName, ...(bridgeTools ? { bridgeTools } : {}) }
}

export async function* withBridgeStep<T>(lease: BridgeLease | undefined, run: (lease?: BridgeLease) => AsyncIterable<T>) {
  try {
    yield* run(lease)
  } finally {
    // A released lease may still own an aborting PTC dispatch; let it emit its
    // session events before `generate()` returns and the host closes the turn
    // (issue #304). A clean continuation handoff keeps running instead.
    if (lease?.close() === true) await lease?.drain?.()
  }
}
