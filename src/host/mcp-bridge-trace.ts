// Structured flight recorder & abort-source attribution for the reverse MCP bridge.
// Every bridged `/call` correlates `callId`, `stepId`, `leaseId`, stage timings
// (`bodyReadMs`, `rebindWaitMs`, `queueWaitMs`, `executeMs`), and the exact
// `abortSource` so operators and tests can distinguish clean step handoffs from
// user turn cancellation, HTTP client disconnect, and narrowed tool-set revokes.

export type BridgeAbortSource =
  | 'none'
  | 'user_turn_abort'
  | 'http_client_abort'
  | 'step_toolset_changed'
  | 'step_owner_changed'
  | 'lease_closed'
  | 'unknown_abort'

export interface BridgeAbortReason {
  readonly __bridgeAbort: true
  readonly source: Exclude<BridgeAbortSource, 'none'>
  readonly detail: string
}

export function makeBridgeAbortReason(
  source: Exclude<BridgeAbortSource, 'none'>,
  detail: string,
): Error & BridgeAbortReason {
  const err = new Error(detail) as Error & BridgeAbortReason
  Object.defineProperties(err, {
    __bridgeAbort: { value: true, enumerable: true },
    source: { value: source, enumerable: true },
    detail: { value: detail, enumerable: true },
  })
  return err
}

export function readBridgeAbortReason(reason: unknown): BridgeAbortReason | undefined {
  if (!reason || typeof reason !== 'object') return undefined
  const r = reason as Partial<BridgeAbortReason>
  if (r.__bridgeAbort === true && typeof r.source === 'string' && typeof r.detail === 'string') {
    return r as BridgeAbortReason
  }
  return undefined
}

export interface AbortClassificationInput {
  turnSignal?: AbortSignal
  clientSignal?: AbortSignal
  stepSignal?: AbortSignal
  stepStopSignal?: AbortSignal
  err?: unknown
}

/**
 * Attribute an abort to its concrete cause in strict priority order:
 * 1. Explicit user/turn cancellation (`turnSignal`) always wins even when the
 *    turn-abort listener also closes the lease synchronously.
 * 2. HTTP client disconnect (`clientSignal`).
 * 3. Step/lease controller abort (`stepStopSignal` / `stepSignal`) tagged with
 *    a `BridgeAbortReason`.
 * 4. Unattributed abort error or signal.
 */
export function classifyBridgeAbort(input: AbortClassificationInput): {
  source: BridgeAbortSource
  detail?: string
} {
  if (input.turnSignal?.aborted) {
    const tagged = readBridgeAbortReason(input.turnSignal.reason)
    const detail = tagged?.detail
      ?? (input.turnSignal.reason instanceof Error
        ? input.turnSignal.reason.message
        : input.turnSignal.reason !== undefined
          ? String(input.turnSignal.reason)
          : 'turn signal aborted')
    return { source: 'user_turn_abort', detail }
  }
  if (input.clientSignal?.aborted) {
    const tagged = readBridgeAbortReason(input.clientSignal.reason)
    return {
      source: 'http_client_abort',
      detail: tagged?.detail ?? 'http client disconnected',
    }
  }
  for (const sig of [input.stepStopSignal, input.stepSignal]) {
    if (!sig?.aborted) continue
    const tagged = readBridgeAbortReason(sig.reason)
    if (tagged) return { source: tagged.source, detail: tagged.detail }
    return {
      source: 'unknown_abort',
      detail: sig.reason instanceof Error ? sig.reason.message : String(sig.reason ?? 'step signal aborted'),
    }
  }
  const errTagged = readBridgeAbortReason(input.err)
  if (errTagged) return { source: errTagged.source, detail: errTagged.detail }
  if (input.err instanceof Error && (input.err.name === 'AbortError' || /\babort/i.test(input.err.message))) {
    return { source: 'unknown_abort', detail: input.err.message }
  }
  return { source: 'none' }
}

export interface BridgeCallTimings {
  totalMs: number
  bodyReadMs: number
  rebindWaitMs: number
  queueWaitMs: number
  executeMs: number
}

export type BridgeCallOutcome =
  | 'ok'
  | 'tool_error'
  | 'aborted'
  | 'unavailable'
  | 'denied'
  | 'error'

export type BridgeDirectBypassState =
  | 'not_applicable'
  | 'disabled'
  | 'used'
  | 'fallback_host_ptc_only'
  | 'latched_ptc_only'

export interface BridgeCallTraceRecord {
  callId: string
  attemptCallIds: string[]
  dshName: string
  dispatchTarget: string
  executionMode: 'ptc' | 'direct'
  directBypass: BridgeDirectBypassState
  initialStepId: string | null
  initialLeaseId: string | null
  finalStepId: string | null
  finalLeaseId: string | null
  stepHandoffDuringCall: boolean
  attempts: number
  staleRetries: number
  ptcConflictRetries: number
  httpStatus: number
  outcome: BridgeCallOutcome
  abortSource: BridgeAbortSource
  abortDetail?: string
  timings: BridgeCallTimings
  startedAt: number
  finishedAt: number
}

export function formatTraceSummary(record: BridgeCallTraceRecord): string {
  const stepTag = record.initialStepId === record.finalStepId
    ? (record.finalStepId ?? 'none')
    : `${record.initialStepId ?? 'none'}->${record.finalStepId ?? 'none'}`
  const leaseTag = record.initialLeaseId === record.finalLeaseId
    ? (record.finalLeaseId ?? 'none')
    : `${record.initialLeaseId ?? 'none'}->${record.finalLeaseId ?? 'none'}`
  const parts = [
    record.outcome,
    `mode=${record.executionMode}`,
    ...(record.directBypass !== 'not_applicable' ? [`bypass=${record.directBypass}`] : []),
    `call=${record.callId}`,
    `lease=${leaseTag}`,
    `step=${stepTag}`,
    `abort=${record.abortSource}`,
  ]
  if (record.stepHandoffDuringCall) parts.push('handoff=1')
  if (record.attempts > 1) parts.push(`attempts=${record.attempts}`)
  const t = record.timings
  return `${parts.join(' ')} total=${t.totalMs.toFixed(1)}ms (rebind=${t.rebindWaitMs.toFixed(1)}ms queue=${t.queueWaitMs.toFixed(1)}ms exec=${t.executeMs.toFixed(1)}ms)`
}

export class BridgeTraceRecorder {
  private readonly maxEntries: number
  private readonly entries: BridgeCallTraceRecord[] = []
  private readonly onTrace?: (record: BridgeCallTraceRecord) => void

  constructor(opts?: { maxEntries?: number; onTrace?: (record: BridgeCallTraceRecord) => void }) {
    this.maxEntries = Math.max(1, opts?.maxEntries ?? 200)
    this.onTrace = opts?.onTrace
  }

  record(entry: BridgeCallTraceRecord): void {
    this.entries.push(entry)
    while (this.entries.length > this.maxEntries) this.entries.shift()
    try {
      this.onTrace?.(entry)
    } catch {
      /* tracing observer must never fail tool execution */
    }
  }

  snapshot(): BridgeCallTraceRecord[] {
    return this.entries.slice()
  }

  clear(): void {
    this.entries.length = 0
  }
}
