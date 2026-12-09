// Per-call execution & retry engine for `/call` on the reverse MCP bridge.
// Extracted from `mcp-bridge.ts` so the server module stays well below the
// 600-line budget while keeping PTC serialization, stale-step rebind retries,
// `PTC_RUNTIME_CONFLICT` backoff, and deferred tool activation in one place.
import { randomUUID } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { bridgeExecutePayload, type BridgeExecutePayload } from './bridge-execute-payload.ts'
import { isStepDisposed, type BridgeStep, type StepToolSet } from './bridge-steps.ts'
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
  isDirectBypassLatchedUnsupported,
  isHostPtcOnlyRejection,
  isPtcCollapsedSchemas,
  isPtcConflictError,
  isStalePtcToolError,
  latchDirectBypassUnsupported,
  resolveBridgeCallTarget,
  resolveStepSchemas,
  runSerializedPtc,
} from './mcp-ptc.ts'
import { ToolChangeHub, waitForToolChange } from './tool-change-hub.ts'
import {
  classifyBridgeAbort,
  formatTraceSummary,
  type BridgeCallOutcome,
  type BridgeCallTraceRecord,
  type BridgeDirectBypassState,
  type BridgeTraceRecorder,
} from './mcp-bridge-trace.ts'

export interface DispatchToolsService {
  schemas(scope?: unknown, toolSet?: StepToolSet): Array<{ name: string; description: string; parameters: Record<string, unknown> }>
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
  resolveBoundStep?: () => BridgeStep | undefined
  callRebindWaitMs: number
  ptcConflictRetryDelaysMs?: readonly number[]
  audit: (outcome: string, detail?: string) => void
  /** Pre-dispatch timings and flight recorder wired from `mcp-bridge.ts`. */
  startedAt?: number
  startedPerfMs?: number
  bodyReadMs?: number
  initialRebindWaitMs?: number
  traceRecorder?: BridgeTraceRecorder
  /** Opt-in direct single-tool bypass under PTC-collapsed steps (Proposal ②). */
  ptcDirectBypass?: boolean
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

export async function executeBridgeToolCall(
  opts: BridgeCallDispatchInput,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const { svc, dshName, args, callId, agent, isPtc, allows, res, clientSignal, toolChanges, resolveBoundStep, callRebindWaitMs, audit } = opts
  const conflictDelays = opts.ptcConflictRetryDelaysMs ?? DEFAULT_PTC_CONFLICT_RETRY_DELAYS_MS
  const startedAt = opts.startedAt ?? Date.now()
  const startedPerfMs = opts.startedPerfMs ?? performance.now()
  const bodyReadMs = opts.bodyReadMs ?? 0
  let rebindWaitMs = opts.initialRebindWaitMs ?? 0
  let queueWaitMs = 0
  let executeMs = 0
  let attempts = 0
  let staleRetries = 0
  let ptcConflictRetries = 0
  const attemptCallIds: string[] = []
  let step = opts.initialStep
  const initialStep = step
  const initialStepId = step?.stepId ?? null
  const initialLeaseId = step?.leaseId ?? null
  let dispatchTarget = dshName
  let executionMode: 'ptc' | 'direct' = (dshName === 'run_code' || Boolean(step && isPtcCollapsedSchemas(step.schemas)) || isPtc) ? 'ptc' : 'direct'
  let directBypass: BridgeDirectBypassState = 'not_applicable'

  const currentExecSignal = (): AbortSignal =>
    step ? AbortSignal.any([clientSignal, step.signal]) : clientSignal

  const currentCancelSignal = (): AbortSignal =>
    step?.turnSignal ? AbortSignal.any([clientSignal, step.turnSignal]) : clientSignal

  const isHardCancelled = (): boolean =>
    clientSignal.aborted || Boolean(step?.turnSignal?.aborted)

  const publishTrace = (
    httpStatus: number,
    outcome: BridgeCallOutcome,
    err?: unknown,
  ): BridgeCallTraceRecord => {
    const abort = classifyBridgeAbort({
      turnSignal: step?.turnSignal ?? initialStep?.turnSignal,
      clientSignal,
      stepSignal: step?.signal ?? initialStep?.signal,
      stepStopSignal: step?.stopSignal ?? initialStep?.stopSignal,
      err,
    })
    const effectiveOutcome: BridgeCallOutcome =
      outcome !== 'ok' && abort.source !== 'none' ? 'aborted' : outcome
    const finishedAt = Date.now()
    const record: BridgeCallTraceRecord = {
      callId,
      attemptCallIds: attemptCallIds.length > 0 ? attemptCallIds.slice() : [callId],
      dshName,
      dispatchTarget,
      executionMode,
      directBypass,
      initialStepId,
      initialLeaseId,
      finalStepId: step?.stepId ?? null,
      finalLeaseId: step?.leaseId ?? null,
      stepHandoffDuringCall: Boolean(
        initialStep?.isHandedOff?.()
        || (initialStepId !== null && step?.stepId !== undefined && step.stepId !== initialStepId),
      ),
      attempts,
      staleRetries,
      ptcConflictRetries,
      httpStatus,
      outcome: effectiveOutcome,
      abortSource: abort.source,
      ...(abort.detail !== undefined ? { abortDetail: abort.detail } : {}),
      timings: {
        totalMs: performance.now() - startedPerfMs,
        bodyReadMs,
        rebindWaitMs,
        queueWaitMs,
        executeMs,
      },
      startedAt,
      finishedAt,
    }
    opts.traceRecorder?.record(record)
    return record
  }

  const refreshStepForCall = async (): Promise<boolean> => {
    if (!resolveBoundStep) return true
    if (step && !step.signal.aborted && !isStepDisposed(step)) return true
    const immediate = resolveBoundStep()
    if (immediate && !immediate.signal.aborted && !isStepDisposed(immediate)) {
      step = immediate
      return true
    }
    if (isHardCancelled()) return false
    const waitStart = performance.now()
    await waitForToolChange(toolChanges, res, callRebindWaitMs)
    rebindWaitMs += performance.now() - waitStart
    step = resolveBoundStep()
    return Boolean(step)
  }

  const runDispatch = async (
    targetName: string,
    targetArgs: unknown,
    cid: string,
    forceDirect = false,
  ): Promise<{ settled?: unknown; err?: unknown; stepUnavailable?: boolean }> => {
    let retriedStale = false
    let conflictIdx = 0
    let attemptIdx = 0
    for (;;) {
      // DSH v4 records one `subCallId` per dispatched call; reusing the id
      // across retries corrupts the session log ("PTC dispatch repeats
      // subCallId"), so every attempt after the first gets a fresh one
      // (issue #304).
      const attemptCallId = attemptIdx === 0 ? cid : 'agy-mcp-' + randomUUID()
      attemptIdx += 1
      attempts += 1
      attemptCallIds.push(attemptCallId)
      if (!(await refreshStepForCall())) {
        return { err: new Error('tool unavailable for this session step'), stepUnavailable: true }
      }
      const call = resolveBridgeCallTarget(step, targetName, targetArgs, { directBypass: forceDirect })
      dispatchTarget = call.name
      executionMode = (call.name === 'run_code' || (!forceDirect && isPtc)) ? 'ptc' : 'direct'
      const execSignal = currentExecSignal()
      let attempt: { settled?: unknown; err?: unknown }
      const execStart = performance.now()
      try {
        const invoke = () => svc.execute(bridgeExecutePayload({
          callId: attemptCallId,
          name: call.name,
          args: call.args,
          signal: execSignal,
          step,
          agent: step?.agent ?? agent,
          // Never spoof the 0.2.1 `parent` PTC token when running a direct call.
          isPtc: forceDirect ? false : isPtc,
          allows,
        }))
        const result = await (step?.runInInitiator ? step.runInInitiator(invoke) : invoke())
        if (step && !Array.isArray((result as { results?: unknown } | null)?.results)) {
          throw new Error('The host returned no tool batch for this step')
        }
        attempt = { settled: settledToolResult(result, attemptCallId) }
      } catch (err) {
        attempt = { err }
      } finally {
        executeMs += performance.now() - execStart
      }
      const errText = attempt.settled !== undefined
        ? resultText(attempt.settled)
        : (attempt.err instanceof Error ? attempt.err.message : String(attempt.err ?? ''))
      if (
        call.name === 'run_code'
        && isPtcConflictError(attempt.err, attempt.settled, errText)
        && !isHardCancelled()
        && conflictIdx < conflictDelays.length
      ) {
        const delayMs = conflictDelays[conflictIdx++] ?? 0
        ptcConflictRetries += 1
        audit(`ptc-conflict: retry ${conflictIdx}/${conflictDelays.length}`)
        await abortableSleep(delayMs, currentCancelSignal())
        continue
      }
      const stepStale = resolveBoundStep !== undefined
        && (isStepDisposed(step) || Boolean(step?.signal.aborted) || resolveBoundStep() === undefined)
      const staleError = stepStale && (
        (attempt.err !== undefined && /unknown tool/i.test(errText))
        || (call.name === 'run_code' && isStalePtcToolError(attempt.settled, errText))
      )
      if (!retriedStale && staleError && !isHardCancelled() && resolveBoundStep !== undefined) {
        retriedStale = true
        staleRetries += 1
        const next = resolveBoundStep()
        if (next && next !== step && !next.signal.aborted && !isStepDisposed(next)) {
          step = next
        } else {
          const waitStart = performance.now()
          await waitForToolChange(toolChanges, res, callRebindWaitMs)
          rebindWaitMs += performance.now() - waitStart
          step = resolveBoundStep()
        }
        if (step) continue
      }
      return attempt
    }
  }

  const executeOnce = async (
    targetName: string,
    targetArgs: unknown,
    cid: string,
  ): Promise<{ settled?: unknown; err?: unknown; stepUnavailable?: boolean }> => {
    const ptcCollapsed = Boolean(step && isPtcCollapsedSchemas(step.schemas))
    const usesPtc = targetName === 'run_code' || ptcCollapsed || isPtc
    const owner = step?.agent ?? agent
    if (!usesPtc) {
      directBypass = 'not_applicable'
      return runDispatch(targetName, targetArgs, cid, false)
    }
    if (targetName === 'run_code') {
      directBypass = 'not_applicable'
      return runSerializedPtc(
        owner,
        currentCancelSignal(),
        () => runDispatch(targetName, targetArgs, cid, false),
        (ms) => { queueWaitMs += ms },
      )
    }
    if (opts.ptcDirectBypass !== true) {
      directBypass = 'disabled'
      return runSerializedPtc(
        owner,
        currentCancelSignal(),
        () => runDispatch(targetName, targetArgs, cid, false),
        (ms) => { queueWaitMs += ms },
      )
    }
    if (isDirectBypassLatchedUnsupported(owner)) {
      directBypass = 'latched_ptc_only'
      return runSerializedPtc(
        owner,
        currentCancelSignal(),
        () => runDispatch(targetName, targetArgs, cid, false),
        (ms) => { queueWaitMs += ms },
      )
    }
    // Single-tool direct bypass: reuse the exact host `tools.execute` entry,
    // `allows`, `toolSet`/`toolStep`, initiator boundary, approval, and trace
    // without `run_code` wrapping or `runSerializedPtc` queueing.
    directBypass = 'used'
    const directResult = await runDispatch(targetName, targetArgs, cid, true)
    if (directResult.stepUnavailable || isHardCancelled()) return directResult
    const directFailed = directResult.err !== undefined
      || Boolean((directResult.settled as { isError?: boolean } | null)?.isError)
    if (directFailed) {
      const failText = directResult.settled !== undefined
        ? resultText(directResult.settled)
        : (directResult.err instanceof Error ? directResult.err.message : String(directResult.err ?? ''))
      // Only fall back on DSH's pre-dispatch `only run_code is callable directly`
      // surface rejection (zero side effects). Never retry permission denials or
      // real tool failures.
      if (isHostPtcOnlyRejection(directResult.err, directResult.settled, failText)) {
        latchDirectBypassUnsupported(owner)
        directBypass = 'fallback_host_ptc_only'
        audit('direct-bypass-fallback: host requires run_code (latched)')
        return runSerializedPtc(
          owner,
          currentCancelSignal(),
          () => runDispatch(targetName, targetArgs, 'agy-mcp-' + randomUUID(), false),
          (ms) => { queueWaitMs += ms },
        )
      }
    }
    return directResult
  }

  let first: { settled?: unknown; err?: unknown; stepUnavailable?: boolean }
  try {
    first = await executeOnce(dshName, args, callId)
  } catch (err) {
    first = { err }
  }
  if (first.stepUnavailable) {
    const rec = publishTrace(403, 'unavailable', first.err)
    audit(formatTraceSummary(rec))
    return { status: 403, body: { error: 'tool unavailable for this session step' } }
  }
  const firstFailed = first.err !== undefined || Boolean((first.settled as { isError?: boolean } | null)?.isError)
  if (firstFailed) {
    const failSignal = first.settled ?? first.err
    const failText = first.settled !== undefined
      ? resultText(first.settled)
      : (first.err instanceof Error ? first.err.message : String(first.err))
    const deferArgs = isDeferredToolSignal(failSignal, failText) && !currentExecSignal().aborted
      ? resolveDeferActivationArgs({
          targetToolName: dshName,
          admittedSchemas: step ? resolveStepSchemas(step, svc) : svc.schemas(agent),
          allows,
        })
      : null

    if (deferArgs !== null) {
      audit('deferred: activating via ' + DEFER_EXECUTE_TOOL_NAME)
      const activation = await executeOnce(DEFER_EXECUTE_TOOL_NAME, deferArgs, 'agy-mcp-' + randomUUID())
      if (activation.stepUnavailable) {
        const rec = publishTrace(403, 'unavailable', activation.err)
        audit(formatTraceSummary(rec))
        return { status: 403, body: { error: 'tool unavailable for this session step' } }
      }
      const actFailed = activation.err !== undefined || Boolean((activation.settled as { isError?: boolean } | null)?.isError)
      if (actFailed || currentExecSignal().aborted) {
        const actErr = activation.settled !== undefined ? resultText(activation.settled) : String(activation.err ?? 'aborted')
        publishTrace(422, 'error', activation.err)
        audit('deferred-activate-failed: ' + actErr.slice(0, 160))
        return { status: 422, body: { ok: false, error: `${failText} (${DEFER_EXECUTE_TOOL_NAME}: ${actErr})` } }
      }
      const retried = await executeOnce(dshName, args, 'agy-mcp-' + randomUUID())
      if (retried.stepUnavailable) {
        const rec = publishTrace(403, 'unavailable', retried.err)
        audit(formatTraceSummary(rec))
        return { status: 403, body: { error: 'tool unavailable for this session step' } }
      }
      const retryFailed = retried.err !== undefined || Boolean((retried.settled as { isError?: boolean } | null)?.isError)
      if (retryFailed) {
        const retryErr = retried.settled !== undefined ? resultText(retried.settled) : String(retried.err)
        publishTrace(422, retried.settled !== undefined ? 'tool_error' : 'error', retried.err)
        audit('deferred-retry-failed: ' + retryErr.slice(0, 200))
        return { status: 422, body: { ok: false, error: retryErr } }
      }
      publishTrace(200, 'ok')
      audit('deferred-retried caller=' + (agent === undefined ? 'none' : 'agent'))
      const rawContent = extractBridgeContentBlocks(retried.settled)
      const annotated = annotateDeferredRetry(resultText(retried.settled), rawContent, dshName)
      return {
        status: 200,
        body: {
          ok: true,
          text: annotated.text,
          ...(annotated.content ? { content: annotated.content } : {}),
        },
      }
    }

    const rec = publishTrace(422, first.settled !== undefined ? 'tool_error' : 'error', first.err)
    audit((formatTraceSummary(rec) + (first.settled !== undefined ? '' : ' err=' + failText)).slice(0, 240))
    return { status: 422, body: { ok: false, error: failText } }
  }

  const rec = publishTrace(200, 'ok')
  audit('ok caller=' + (agent === undefined ? 'none' : 'agent'), formatTraceSummary(rec))
  const content = extractBridgeContentBlocks(first.settled)
  return {
    status: 200,
    body: {
      ok: true,
      text: resultText(first.settled),
      ...(content ? { content } : {}),
    },
  }
}
