import type { BridgeLease } from '../common/protocol.ts'
import { randomBytes } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'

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
  readonly declarations: readonly { name: string }[]
}
interface AssemblyStep {
  agent: { session: { id: string } }
  signal: AbortSignal
  toolSet: StepToolSet
  /** Present on 0.2.3+; forwarded so `tools.execute` admits the exact step. */
  toolStep?: StepToolSelection
}
export interface BridgeStep extends AssemblyStep {
  schemas: StepSchemas
  /** Re-enter the host driver's initiator scope for this validated live step. */
  runInInitiator?: <T>(fn: () => T) => T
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
}): { toolSet: StepToolSet; toolStep?: StepToolSelection } | undefined {
  const declared = context.toolStep
  const toolStep = declared && Array.isArray(declared.declarations) ? declared : undefined
  // A transitional host may carry both; keep the 0.2.2 view and still forward
  // the 0.2.3 selection rather than silently dropping one of them.
  if (context.toolSet) return { toolSet: context.toolSet, ...(toolStep ? { toolStep } : {}) }
  if (!toolStep) return undefined
  const agent = context.agent
  return {
    toolStep,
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

// The host owns the admitted set. Only an active generation may borrow it.
export class BridgeSteps {
  private readonly assemblies = new WeakMap<object, AssemblyStep>()
  private readonly owners = new WeakMap<object, { key: string; token: string }>()
  private readonly leases = new WeakMap<object, AbortController>()
  private readonly active = new Map<string, BridgeStep & { stop: AbortController }>()

  private revoke(token: string): void {
    this.active.get(token)?.stop.abort()
    this.active.delete(token)
  }

  capture(context: Partial<AssemblyStep>): void {
    const { agent, signal } = context
    const tools = stepToolsOf(context)
    if (agent && signal && tools) {
      const previous = this.owners.get(agent)
      if (previous && this.assemblies.get(agent)?.toolSet !== tools.toolSet) this.revoke(previous.token)
      this.assemblies.set(agent, { agent, signal, ...tools })
    }
  }

  enter(
    agent: object | undefined,
    options: Pick<GenerateOptions, 'tools' | 'signal'> & { sessionId?: string; purpose?: string },
    runInInitiator?: <T>(fn: () => T) => T,
  ) {
    const assembly = agent && this.assemblies.get(agent)
    if (!agent || !assembly || assembly.signal.aborted || !options.signal ||
      options.signal !== assembly.signal || String(options.sessionId) !== String(assembly.agent.session.id) ||
      (options.purpose && options.purpose !== 'chat')) return
    this.leases.get(agent)?.abort()
    const stop = new AbortController()
    this.leases.set(agent, stop)
    const signal = AbortSignal.any([assembly.signal, stop.signal])
    const step: BridgeStep & { stop: AbortController } = {
      ...assembly,
      schemas: options.tools ?? [],
      signal,
      stop,
      ...(runInInitiator
        ? { runInInitiator: <T>(fn: () => T): T => (signal.aborted ? fn() : runInInitiator(fn)) }
        : {}),
    }
    let token: string | undefined
    const close = () => {
      stop.abort()
      if (token && this.active.get(token) === step) this.revoke(token)
    }
    const bind = (key: string) => {
      step.signal.throwIfAborted()
      if (this.assemblies.get(agent) !== assembly) throw new Error('The host step has ended')
      let owner = this.owners.get(agent)
      if (!owner || owner.key !== key) {
        if (owner) this.revoke(owner.token)
        owner = { key, token: randomBytes(32).toString('hex') }
        this.owners.set(agent, owner)
      }
      token = owner.token
      if (this.active.get(token) !== step) this.revoke(token)
      this.active.set(token, step)
      return token
    }
    return { bind, close, resume: () => {
      const owner = this.owners.get(agent)
      if (owner) bind(owner.key)
    } }
  }

  resolve(token: string): BridgeStep | undefined {
    const step = this.active.get(token)
    return step && !step.signal.aborted ? step : undefined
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

export function enterHostStep(ctx: Context, steps: BridgeSteps, options: Parameters<BridgeSteps['enter']>[1], serverName = '') {
  if (!options.sessionId) return
  const agents = ctx.get('agents') as AgentsWithInitiator | undefined
  const agent = agents?.get(options.sessionId)
  // Only re-enter DSH's initiator AsyncLocalStorage boundary for calls backed by
  // a live capability token captured inside the agent's own active driver.
  const runInInitiator = agent !== undefined ? boundaryFor(agents, agent, options.sessionId) : undefined
  const lease = steps.enter(agent, options, runInInitiator)
  return lease && { ...lease, serverName }
}

export async function* withBridgeStep<T>(lease: BridgeLease | undefined, run: (lease?: BridgeLease) => AsyncIterable<T>) {
  try {
    yield* run(lease)
  } finally {
    lease?.close()
  }
}
