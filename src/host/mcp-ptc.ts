// PTC (Programmatic Tool Calling) unfolding & dispatch helpers for the reverse
// MCP bridge. When a DSH preset runs in `mode: ptc`, `PtcExecutor.describe()`
// collapses `options.tools` (= `step.schemas`) to `[run_code]` and rejects any
// top-level `tools.execute()` call whose name !== 'run_code'.
//
// Here we:
//  1. Unfold the real step-admitted schemas via `svc.schemas(step.agent, step.toolSet)`
//     so `/tools` and `/call` admission see the session's actual non-deferred tools;
//  2. Dispatch bridged calls inside PTC steps through `run_code` while keeping the
//     `allows`-filtered `step.toolSet`, preserving host guards, pre-execute hooks,
//     allowlist isolation, and image attachments.
import { extractMcpContentBlocks } from './mcp-schema.ts'

export type PtcStepSchemas = Array<{ name: string; description: string; parameters: Record<string, unknown> }>

export interface PtcStepToolSet {
  view(scope?: unknown): ReadonlyMap<string, unknown>
}

export interface PtcStepLike {
  agent: unknown
  toolSet: PtcStepToolSet
  schemas: PtcStepSchemas
}

export interface PtcToolsServiceView {
  schemas(scope?: unknown, toolSet?: PtcStepToolSet): PtcStepSchemas
}

export function isPtcCollapsedSchemas(schemas: readonly { name: string }[] | undefined): boolean {
  // Only the FOLDED shape counts: `[run_code]` and nothing else. A normal step
  // that happens to include `run_code` alongside its real tools is not PTC.
  return Boolean(schemas && schemas.length === 1 && schemas[0]?.name === 'run_code')
}

export function resolveStepSchemas(
  step: PtcStepLike | undefined,
  svc: PtcToolsServiceView | undefined,
): PtcStepSchemas {
  if (!step) return []
  if (!isPtcCollapsedSchemas(step.schemas) || !svc) return step.schemas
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
const HOST_PTC_ONLY_RE = /only\s+[`"']?run_code[`"']?\s+is callable directly|from inside a\s+[`"']?run_code[`"']?\s+program instead/i

const ptcQueues = new WeakMap<object, Promise<void>>()
const ptcDirectUnsupported = new WeakSet<object>()

export function isDirectBypassLatchedUnsupported(owner: unknown): boolean {
  return Boolean(owner && (typeof owner === 'object' || typeof owner === 'function') && ptcDirectUnsupported.has(owner as object))
}

export function latchDirectBypassUnsupported(owner: unknown): void {
  if (owner && (typeof owner === 'object' || typeof owner === 'function')) {
    ptcDirectUnsupported.add(owner as object)
  }
}

export function resetDirectBypassLatch(owner: unknown): void {
  if (owner && (typeof owner === 'object' || typeof owner === 'function')) {
    ptcDirectUnsupported.delete(owner as object)
  }
}

/**
 * Match ONLY DSH's pre-dispatch PTC surface rejection (`only run_code is callable
 * directly`). This check runs before `tools/pre-execute` and before any tool
 * body executes, so falling back to `run_code` has zero side effects. Never
 * matches permission denials, sandbox errors, or real tool execution errors.
 */
export function isHostPtcOnlyRejection(err: unknown, settled: unknown, text: string): boolean {
  if (err !== undefined && HOST_PTC_ONLY_RE.test(err instanceof Error ? err.message : String(err))) return true
  if (!settled || typeof settled !== 'object' || (settled as { isError?: boolean }).isError !== true) return false
  return HOST_PTC_ONLY_RE.test(text)
}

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
  onQueueWait?: (ms: number) => void,
): Promise<T> {
  if (!owner || (typeof owner !== 'object' && typeof owner !== 'function')) {
    onQueueWait?.(0)
    return fn()
  }
  const key = owner as object
  const prev = ptcQueues.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const nextTail = prev.then(() => gate, () => gate)
  ptcQueues.set(key, nextTail)
  const queueStart = performance.now()
  let waitRecorded = false
  const recordWait = (): void => {
    if (waitRecorded) return
    waitRecorded = true
    onQueueWait?.(performance.now() - queueStart)
  }
  try {
    await waitGateOrAbort(prev, signal)
    recordWait()
    if (signal.aborted) throw signal.reason ?? new Error('aborted')
    return await fn()
  } catch (err) {
    recordWait()
    throw err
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
  opts?: { directBypass?: boolean },
): { name: string; args: unknown } {
  if (!step || targetName === 'run_code' || !isPtcCollapsedSchemas(step.schemas) || opts?.directBypass === true) {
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
