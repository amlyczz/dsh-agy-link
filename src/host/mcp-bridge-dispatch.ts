// Per-call execution & retry engine for `/call` on the reverse MCP bridge.
// Extracted from `mcp-bridge.ts` so the server module stays well below the
// 600-line budget while keeping PTC serialization, stale-step rebind retries,
// `PTC_RUNTIME_CONFLICT` backoff, and deferred tool activation in one place.
import { randomUUID } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { bridgeExecutePayload, type BridgeExecutePayload } from './bridge-execute-payload.ts'
import { isStepDisposed, isStepDispatchOpen, type BridgeStep } from './bridge-steps.ts'
import {
  annotateDeferredRetry,
  DEFER_EXECUTE_TOOL_NAME,
  isDeferredToolSignal,
  resolveDeferActivationArgs,
} from './mcp-defer.ts'
import {
  abortableSleep,
  DEFAULT_PTC_CONFLICT_RETRY_DELAYS_MS,
  extractBridgeContentBlocks,
  type BridgeImageReader,
  hostToolSchemas,
  type PtcToolsServiceView,
  isPtcCollapsedSchemas,
  isPtcConflictError,
  isStalePtcToolError,
  resolveBridgeCallTarget,
  resolveStepSchemas,
  runSerializedPtc,
} from './mcp-ptc.ts'
import { ToolChangeHub, waitForToolChange } from './tool-change-hub.ts'

export interface DispatchToolsService extends PtcToolsServiceView {
  execute(input: BridgeExecutePayload): Promise<unknown>
}

export interface BridgeCallDispatchInput {
  svc: DispatchToolsService
  dshName: string
  args: unknown
  callId: string
  initialStep: BridgeStep | undefined
  agent: unknown
  isPtc: boolean
  allows: (name: string) => boolean
  res: ServerResponse
  clientSignal: AbortSignal
  toolChanges: ToolChangeHub
  route?: string
  grant?: () => string | undefined
  waitForStep?: () => Promise<void>
  resolveBoundStep?: () => BridgeStep | undefined
  callRebindWaitMs: number
  ptcConflictRetryDelaysMs?: readonly number[]
  audit: (outcome: string) => void
  readImage?: BridgeImageReader
  onToolResultMeta?: (event: { sessionId: string; dshName: string; meta: unknown }) => void
  sessionHeader?: string
}

/** Best-effort extraction of readable text from an execution result. */
export function resultText(result: unknown): string {
  if (result === null || result === undefined) return ''
  const r = result as { content?: unknown; output?: unknown; text?: unknown }
  if (Array.isArray(r.content)) {
    const parts: string[] = []
    for (const b of r.content) {
      const blk = b as { type?: string; text?: unknown }
      if (blk && blk.type === 'text' && typeof blk.text === 'string') parts.push(blk.text)
    }
    if (parts.length > 0) return parts.join('\n')
  }
  if (typeof r.text === 'string') return r.text
  if (typeof r.output === 'string') return r.output
  try {
    return JSON.stringify(result, null, 2)
  } catch {
    return String(result)
  }
}

/**
 * Project one settled call out of a DSH 0.2.2 `ToolBatchResult`
 * (`{ results: [{ callId, result }] }`). A 0.2.1 single `ToolExecutionResult`
 * passes through untouched so one bridge serves both API shapes.
 */
export function settledToolResult(result: unknown, callId: string): unknown {
  const results = (result as { results?: unknown } | null | undefined)?.results
  if (!Array.isArray(results)) return result
  const settled = results.find((entry) => (entry as { callId?: unknown } | null)?.callId === callId)
  const inner = (settled as { result?: unknown } | undefined)?.result
  if (inner == null) throw new Error('No settled result for this tool call')
  return inner
}

function stillAdmitted(step: BridgeStep | undefined, { svc, agent, grant }: BridgeCallDispatchInput, target: string): boolean {
  if (!step) return true
  if (step.agent !== agent || step.signal.aborted || !isStepDispatchOpen(step)) return false
  return (!grant && !svc.getAll && !step.toolStep) || resolveStepSchemas(step, svc).some(tool => tool.name === target)
}

function staleDispatch(
  step: BridgeStep | undefined, name: string,
  attempt: { err?: unknown; settled?: unknown }, text: string,
): boolean {
  // Only a provably stale step (aborted/disposed/missing) may replay a call
  // that already entered `svc.execute`. A live step whose replacement has not
  // bound yet (a transient handoff gap where `resolve()` is momentarily
  // undefined) is NOT stale evidence: retrying on a downstream "unknown tool"
  // message would duplicate a side effect that already ran.
  const staleStep = step === undefined || step.signal.aborted || isStepDisposed(step)
  if (!staleStep) return false
  return (attempt.err !== undefined && /unknown tool/i.test(text))
    || (name === 'run_code' && isStalePtcToolError(attempt.settled, text))
}

/** Surface an actionable preset hint when DSH auto-review rejects a synthetic bridge callId (#462). */
function formatBridgeToolError(dshName: string, text: string): string {
  if (!/auto-review:\s*the pending root call is missing or ambiguous in the session log/i.test(text)) {
    return text
  }
  return (
    `${text}\n` +
    `[dsh-agy-link] DSH Auto review preset cannot verify reverse-bridged MCP call "${dshName}" because synthetic bridge call IDs are not written to the session log. ` +
    'Switch the session permission preset to Workspace Write (/permission workspace-write) to execute bridged host tools, or avoid Auto review on agy-link sessions.'
  )
}

function bridgeSuccess(
  opts: BridgeCallDispatchInput,
  step: BridgeStep | undefined,
  settled: unknown,
  text: string,
  content: unknown,
): { status: number; body: Record<string, unknown> } {
  const meta = (settled as { meta?: unknown } | null | undefined)?.meta
  if (meta !== undefined && meta !== null && opts.onToolResultMeta !== undefined) {
    const agentSessionId = (step?.agent as { session?: { id?: unknown } } | undefined)?.session?.id
    const sessionId = (opts.sessionHeader ?? '') || (typeof agentSessionId === 'string' ? agentSessionId : '')
    try {
      opts.onToolResultMeta({ sessionId, dshName: opts.dshName, meta })
    } catch (err) {
      opts.audit('meta-forward-failed: ' + String(err).slice(0, 120))
    }
  }
  return { status: 200, body: { ok: true, text, ...(content ? { content } : {}) } }
}

type DispatchOutcome = { settled?: unknown; err?: unknown; stepUnavailable?: boolean }

async function runDispatchAttemptLoop(
  opts: BridgeCallDispatchInput,
  state: { getStep: () => BridgeStep | undefined; setStep: (s: BridgeStep | undefined) => void },
  targetName: string,
  targetArgs: unknown,
  cid: string,
  waitForStep: () => Promise<void>,
): Promise<DispatchOutcome> {
  const { svc, dshName, agent, isPtc, allows, clientSignal, resolveBoundStep, audit } = opts
  const conflictDelays = opts.ptcConflictRetryDelaysMs ?? DEFAULT_PTC_CONFLICT_RETRY_DELAYS_MS
  const revoked = () => opts.grant !== undefined && !opts.grant()
  const refreshStepForCall = (): boolean => {
    const cur = state.getStep()
    if (!resolveBoundStep) return cur ? isStepDispatchOpen(cur) : true
    if (!opts.grant && cur && !svc.getAll && !cur.toolStep && !cur.signal.aborted && !isStepDisposed(cur) && isStepDispatchOpen(cur)) return true
    const next = resolveBoundStep()
    state.setStep(next)
    return Boolean(next && !next.signal.aborted && !isStepDisposed(next) && isStepDispatchOpen(next))
  }
  let retriedStale = false
  let conflictIdx = 0
  let attemptIdx = 0
  for (;;) {
    const attemptCallId = attemptIdx === 0 ? cid : 'agy-mcp-' + randomUUID()
    attemptIdx += 1
    if (!refreshStepForCall()) {
      if (revoked()) return { stepUnavailable: true }
      await waitForStep()
      if (!refreshStepForCall()) return { stepUnavailable: true }
    }
    const step = state.getStep()
    if (!allows(dshName) || !allows(targetName) || !stillAdmitted(step, opts, targetName)) {
      return { err: new Error('tool unavailable for this session step'), stepUnavailable: true }
    }
    const call = resolveBridgeCallTarget(step, targetName, targetArgs)
    const execSignal = step ? AbortSignal.any([clientSignal, step.signal]) : clientSignal
    let attempt: { settled?: unknown; err?: unknown }
    try {
      const invoke = () => svc.execute(bridgeExecutePayload({ callId: attemptCallId, name: call.name, args: call.args, signal: execSignal, step, agent: step?.agent ?? agent, isPtc, allows }))
      const result = await (step?.runInInitiator ? step.runInInitiator(invoke) : invoke())
      if (step && !Array.isArray((result as { results?: unknown } | null)?.results)) throw new Error('The host returned no tool batch for this step')
      attempt = { settled: settledToolResult(result, attemptCallId) }
    } catch (err) {
      attempt = { err }
    }
    const errText = attempt.settled !== undefined ? resultText(attempt.settled) : (attempt.err instanceof Error ? attempt.err.message : String(attempt.err ?? ''))
    if (call.name === 'run_code' && isPtcConflictError(attempt.err, attempt.settled, errText) && !clientSignal.aborted && conflictIdx < conflictDelays.length) {
      if (revoked()) return { stepUnavailable: true }
      const delayMs = conflictDelays[conflictIdx++] ?? 0
      audit(`ptc-conflict: retry ${conflictIdx}/${conflictDelays.length}`)
      await abortableSleep(delayMs, clientSignal)
      continue
    }
    if (!retriedStale && !clientSignal.aborted && resolveBoundStep && staleDispatch(step, call.name, attempt, errText)) {
      retriedStale = true
      const next = resolveBoundStep()
      if (next && next !== step && !next.signal.aborted && !isStepDisposed(next) && isStepDispatchOpen(next)) {
        state.setStep(next)
      } else {
        if (revoked()) return { stepUnavailable: true }
        await waitForStep()
        state.setStep(resolveBoundStep())
      }
      if (revoked()) return { stepUnavailable: true }
      if (state.getStep()) continue
    }
    return attempt
  }
}

async function handleFailedBridgeCall(
  opts: BridgeCallDispatchInput,
  step: BridgeStep | undefined,
  first: DispatchOutcome,
  execSignal: AbortSignal,
  executeOnce: (targetName: string, targetArgs: unknown, cid: string) => Promise<DispatchOutcome>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const { svc, dshName, args, agent, allows, audit, readImage } = opts
  const failSignal = first.settled ?? first.err
  const failText = first.settled !== undefined ? resultText(first.settled) : (first.err instanceof Error ? first.err.message : String(first.err))
  const deferArgs = isDeferredToolSignal(failSignal, failText) && !execSignal.aborted
    ? resolveDeferActivationArgs({ targetToolName: dshName, admittedSchemas: step ? resolveStepSchemas(step, svc) : hostToolSchemas(svc, agent), allows })
    : null
  if (deferArgs === null) {
    audit((first.settled !== undefined ? 'tool returned error' : 'failed: ' + failText).slice(0, 200))
    return { status: 422, body: { ok: false, error: formatBridgeToolError(dshName, failText) } }
  }
  audit('deferred: activating via ' + DEFER_EXECUTE_TOOL_NAME)
  const activation = await executeOnce(DEFER_EXECUTE_TOOL_NAME, deferArgs, 'agy-mcp-' + randomUUID())
  if (activation.stepUnavailable) return { status: 403, body: { error: 'tool unavailable for this session step' } }
  const actFailed = activation.err !== undefined || Boolean((activation.settled as { isError?: boolean } | null)?.isError)
  if (actFailed || execSignal.aborted) {
    const actErr = activation.settled !== undefined ? resultText(activation.settled) : String(activation.err ?? 'aborted')
    audit('deferred-activate-failed: ' + actErr.slice(0, 160))
    return { status: 422, body: { ok: false, error: `${failText} (${DEFER_EXECUTE_TOOL_NAME}: ${actErr})` } }
  }
  const retried = await executeOnce(dshName, args, 'agy-mcp-' + randomUUID())
  if (retried.stepUnavailable) return { status: 403, body: { error: 'tool unavailable for this session step' } }
  const retryFailed = retried.err !== undefined || Boolean((retried.settled as { isError?: boolean } | null)?.isError)
  if (retryFailed) {
    const retryErr = retried.settled !== undefined ? resultText(retried.settled) : String(retried.err)
    audit('deferred-retry-failed: ' + retryErr.slice(0, 200))
    return { status: 422, body: { ok: false, error: formatBridgeToolError(dshName, retryErr) } }
  }
  audit('deferred-retried caller=' + (agent === undefined ? 'none' : 'agent'))
  const rawContent = await extractBridgeContentBlocks(retried.settled, readImage)
  const annotated = annotateDeferredRetry(resultText(retried.settled), rawContent, dshName)
  return bridgeSuccess(opts, step, retried.settled, annotated.text, annotated.content)
}

export async function executeBridgeToolCall(
  opts: BridgeCallDispatchInput,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const { dshName, args, callId, agent, isPtc, res, clientSignal, toolChanges, callRebindWaitMs, audit, readImage } = opts
  let step = opts.initialStep
  const state = { getStep: () => step, setStep: (s: BridgeStep | undefined) => { step = s } }
  const waitForStep = opts.waitForStep ?? (() => waitForToolChange(toolChanges, res, callRebindWaitMs, opts.route))
  const executeOnce = (targetName: string, targetArgs: unknown, cid: string): Promise<DispatchOutcome> => {
    const usesPtc = targetName === 'run_code' || Boolean(step && isPtcCollapsedSchemas(step.schemas)) || isPtc
    const owner = step?.agent ?? agent
    return usesPtc
      ? runSerializedPtc(owner, clientSignal, () => runDispatchAttemptLoop(opts, state, targetName, targetArgs, cid, waitForStep))
      : runDispatchAttemptLoop(opts, state, targetName, targetArgs, cid, waitForStep)
  }
  const first = await executeOnce(dshName, args, callId)
  if (first.stepUnavailable) return { status: 403, body: { error: 'tool unavailable for this session step' } }
  const firstFailed = first.err !== undefined || Boolean((first.settled as { isError?: boolean } | null)?.isError)
  if (firstFailed) {
    const execSignal = step ? AbortSignal.any([clientSignal, step.signal]) : clientSignal
    return handleFailedBridgeCall(opts, step, first, execSignal, executeOnce)
  }
  audit('ok caller=' + (agent === undefined ? 'none' : 'agent'))
  return bridgeSuccess(opts, step, first.settled, resultText(first.settled), await extractBridgeContentBlocks(first.settled, readImage))
}
