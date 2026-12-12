// PTC entry selection and dispatch for the reverse MCP bridge. Legacy DSH
// exposes bindings through a filtered toolSet. Registry-based DSH exposes
// run_code alone and authorizes its nested calls against the captured step.
import { extractMcpContentBlocks } from './mcp-schema.ts'

export type PtcStepSchemas = Array<{ name: string; description: string; parameters: Record<string, unknown>; _meta?: Record<string, unknown> }>

export interface PtcStepToolSet {
  view(scope?: unknown): ReadonlyMap<string, unknown>
}

export interface PtcStepLike {
  agent: unknown
  toolStep?: object
  toolSet: PtcStepToolSet
  schemas: PtcStepSchemas
}

export interface PtcToolsServiceView {
  schemas?(scope?: unknown, toolSet?: PtcStepToolSet): PtcStepSchemas
  getAll?(scope?: unknown): ReadonlyArray<PtcStepSchemas[number]>
}

/** Project public root entries only. Execution callbacks and registry metadata stay in DSH. */
export function hostToolSchemas(svc: PtcToolsServiceView, agent: unknown): PtcStepSchemas {
  if (svc.getAll) return svc.getAll(agent).map(({ name, description, parameters }) => ({ name, description, parameters }))
  if (svc.schemas) return svc.schemas(agent)
  throw new Error('DSH tools service has no registry or schema reader')
}

export function isPtcCollapsedSchemas(schemas: readonly { name: string }[] | undefined): boolean {
  // Only the FOLDED shape counts: `[run_code]` and nothing else. A normal step
  // that happens to include `run_code` alongside its real tools is not PTC.
  return Boolean(schemas && schemas.length === 1 && schemas[0]?.name === 'run_code')
}

function liveRegistryEntries(step: PtcStepLike, getAll: NonNullable<PtcToolsServiceView['getAll']>): PtcStepSchemas {
  const pinned = step.toolSet.view(step.agent)
  const live = new Map(getAll(step.agent).map(entry => [entry.name, entry]))
  return step.schemas.filter(({ name }) => {
    const entry = pinned.get(name)
    return entry !== undefined && live.get(name) === entry
  })
}

/** A replacement needs a new step. An intentionally filtered catalog does not. */
export function registryGap(step: PtcStepLike, svc: PtcToolsServiceView, target?: string): boolean {
  if (!svc.getAll || !step.schemas.length) return false
  const live = liveRegistryEntries(step, svc.getAll.bind(svc))
  return !live.length || (target !== undefined && step.schemas.some(t => t.name === target) && !live.some(t => t.name === target))
}

/** Only legacy toolSet hosts apply the bridge's denylist to the program's SDK bindings. */
export function resolveStepSchemas(
  step: PtcStepLike | undefined,
  svc: PtcToolsServiceView | undefined,
): PtcStepSchemas {
  if (!step) return []
  const entries = svc?.getAll ? liveRegistryEntries(step, svc.getAll.bind(svc)) : legacySchemas(step, svc)
  return step.toolStep || svc?.getAll ? entries.filter(tool => tool.name !== 'run_code') : entries
}

function legacySchemas(step: PtcStepLike, svc: PtcToolsServiceView | undefined): PtcStepSchemas {
  if (!isPtcCollapsedSchemas(step.schemas) || !svc?.schemas) return step.schemas
  try {
    const unfolded = svc.schemas(step.agent, step.toolSet)
    if (Array.isArray(unfolded) && unfolded.length > 0) {
      // Never widen past what this step admits: `run_code` is an executor, not
      // a licence to call a tool the step did not declare.
      const admitted = new Set(step.toolSet.view(step.agent).keys())
      const filtered = unfolded.filter(tool => admitted.has(tool.name))
      if (filtered.length > 0) return filtered
    }
  } catch {
    // Host tools service may not accept (agent, toolSet) in older versions or mocks.
  }
  return step.schemas
}

export const DEFAULT_PTC_CONFLICT_RETRY_DELAYS_MS: readonly number[] = [40, 80, 160, 320, 500]

const PTC_CONFLICT_RE = /PTC_RUNTIME_CONFLICT|persistent PTC does not accept concurrent runs/i
const STALE_PTC_TOOL_RE = /\btools(?:\.[A-Za-z0-9_$]+|\[['"][^'"]+['"]\])\s+is not a function|unknown tool|Cannot read properties of undefined\s*\(reading\s+['"]?(?:tools|call)/i

const ptcQueues = new WeakMap<object, Promise<void>>()

function waitGateOrAbort(prev: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
  return new Promise<void>((resolve, reject) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      reject(signal.reason ?? new Error('aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    const done = (): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      resolve()
    }
    void prev.then(done, done)
  })
}

/**
 * Serialize `run_code` dispatches per DSH `agent` (`stateOwner`) so parallel
 * bridged MCP calls never collide on `ProgramWorker.assertIdle()`.
 */
export async function runSerializedPtc<T>(
  owner: unknown,
  signal: AbortSignal,
  fn: () => Promise<T>,
): Promise<T> {
  if (!owner || (typeof owner !== 'object' && typeof owner !== 'function')) {
    return fn()
  }
  const key = owner as object
  const prev = ptcQueues.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const nextTail = prev.then(() => gate, () => gate)
  ptcQueues.set(key, nextTail)
  try {
    await waitGateOrAbort(prev, signal)
    if (signal.aborted) throw signal.reason ?? new Error('aborted')
    return await fn()
  } finally {
    release()
    if (ptcQueues.get(key) === nextTail) ptcQueues.delete(key)
  }
}

/**
 * Wait (bounded) for the serialized PTC chain of `owner` to settle.
 *
 * A user abort can leave a `run_code` dispatch that emits its
 * `tool/ptc-dispatch` event *after* the host already wrote `turn/end`, which
 * makes DSH v4 refuse the session (`tool/ptc-dispatch is outside an open
 * turn`, issue #304). Draining before `generate()` returns keeps the event
 * inside the turn.
 */
export async function drainPtcQueue(owner: unknown, timeoutMs = 3_000): Promise<void> {
  if (!owner || (typeof owner !== 'object' && typeof owner !== 'function')) return
  const key = owner as object
  const deadline = Date.now() + Math.max(0, timeoutMs)
  for (;;) {
    const tail = ptcQueues.get(key)
    if (tail === undefined) return
    const remaining = deadline - Date.now()
    if (remaining <= 0) return
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      tail.catch(() => undefined),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, remaining); timer.unref?.() }),
    ])
    if (timer !== undefined) clearTimeout(timer)
    if (ptcQueues.get(key) === tail) return
  }
}

export function isPtcConflictError(err: unknown, settled: unknown, text: string): boolean {
  if (err !== undefined && PTC_CONFLICT_RE.test(err instanceof Error ? err.message : String(err))) return true
  // A SUCCESSFUL result may quote the marker (reading this repo's changelog or
  // the issue that introduced it). Only an error result can be a real conflict,
  // otherwise the bridge retried good calls and wrote duplicate subCallIds
  // (issue #304).
  if (!settled || typeof settled !== 'object' || (settled as { isError?: boolean }).isError !== true) return false
  if (PTC_CONFLICT_RE.test(text)) return true
  try {
    return PTC_CONFLICT_RE.test(JSON.stringify(settled))
  } catch {
    return false
  }
}

export function isStalePtcToolError(settled: unknown, text: string): boolean {
  if (!settled || typeof settled !== 'object' || (settled as { isError?: boolean }).isError !== true) return false
  return STALE_PTC_TOOL_RE.test(text)
}

export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal.reason ?? new Error('aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function buildPtcCallProgram(
  targetName: string,
  targetArgs: unknown,
  runCodeDescription = '',
): { code: string; description: string } {
  const argsJson = JSON.stringify(targetArgs ?? {})
  const isPython = /\bpython\b/i.test(runCodeDescription)
  // DSH's default persistent PTC runtime uses `scoped-repl` (`stripTypeScriptTypes`
  // with no wrapping function body) and passes `discardCompletion: true`:
  // top-level `return` fails syntax checks and completion values are dropped,
  // so evaluate inside an async IIFE and publish results via `inspect(...)`.
  const code = isPython
    ? `import json\n__r = await getattr(tools, ${JSON.stringify(targetName)})(json.loads(${JSON.stringify(argsJson)}))\nif __r is not None:\n    (inspect if 'inspect' in globals() else print)(__r)`
    : `await (async () => { const __r = await tools[${JSON.stringify(targetName)}](${argsJson}); if (typeof inspect === "function") { if (__r !== undefined) inspect(__r); } else if (__r !== undefined) { console.log(typeof __r === "string" ? __r : JSON.stringify(__r)); } })();`
  return { code, description: 'mcp-bridge: ' + targetName }
}

export function resolveBridgeCallTarget(
  step: PtcStepLike | undefined,
  targetName: string,
  targetArgs: unknown,
): { name: string; args: unknown } {
  if (!step || targetName === 'run_code' || !isPtcCollapsedSchemas(step.schemas)) {
    return { name: targetName, args: targetArgs ?? {} }
  }
  const runCodeDesc = step.schemas.find(t => t.name === 'run_code')?.description ?? ''
  return {
    name: 'run_code',
    args: buildPtcCallProgram(targetName, targetArgs, runCodeDesc),
  }
}

export function extractBridgeContentBlocks(
  settled: unknown,
): Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> | undefined {
  const direct = extractMcpContentBlocks(settled)
  if (direct) return direct
  const extras = (settled as { additionalContexts?: unknown } | null | undefined)?.additionalContexts
  if (!Array.isArray(extras)) return undefined
  for (const ctxMsg of extras) {
    const blocks = extractMcpContentBlocks(ctxMsg)
    if (blocks) return blocks
  }
  return undefined
}
