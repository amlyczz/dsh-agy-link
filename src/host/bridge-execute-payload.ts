// The payload for one bridged tool call, assembled so every supported DSH
// version can read the fields it knows and ignore the rest.
//
// This is deliberately a pure function of its inputs: the shape has grown once
// per host revision (0.2.1 single call, 0.2.2 batch, 0.2.3 `toolStep`) and each
// growth broke the bridge in production, so it gets its own module and its own
// regression suite instead of living inline in the HTTP handler.
import type { BridgeStep, StepToolSet } from './bridge-steps.ts'

export interface BridgeExecutePayload {
  /** DSH 0.2.2+ batch shape; `arguments` is the raw model JSON text. */
  calls: Array<{ type: 'tool-call'; id: string; name: string; arguments: string }>
  /** DSH 0.2.1 single-call shape; ignored by 0.2.2+. */
  callId?: string
  name?: string
  arguments?: unknown
  toolSet?: StepToolSet
  /** DSH 0.2.3+ step-owned selection (renamed from `toolSet`). */
  toolStep?: unknown
  agent?: unknown
  /**
   * DSH 0.2.1 PTC nested-dispatch token (#66). 0.2.2 gates PTC on the execution
   * source instead, so native calls never set it; a PTC scope keeps it so a
   * 0.2.1 host still treats the bridged call as a nested dispatch.
   */
  parent?: symbol
  /**
   * Caller-owned cancellation, required by DSH's `ToolExecutionInput`. Tools
   * read `exec.signal` before/while they settle, so a call without one throws
   * `Cannot read properties of undefined (reading 'aborted')`.
   */
  signal: AbortSignal
}

export interface BridgeExecuteInput {
  callId: string
  name: string
  args: unknown
  signal: AbortSignal
  step: BridgeStep | undefined
  agent: unknown
  isPtc: boolean
  /** Bridge allowlist / scope policy, applied to the step's admitted tools. */
  allows: (name: string) => boolean
}

/**
 * Build the one payload the bridge sends to `tools.execute`.
 * @param input - the call, its step binding, and the active policy.
 * @returns the cross-version payload.
 */
export function bridgeExecutePayload(input: BridgeExecuteInput): BridgeExecutePayload {
  const { callId, name, args, signal, step, agent, isPtc, allows } = input
  return {
    calls: [{
      type: 'tool-call',
      id: callId,
      name,
      // The batch API expects the raw model JSON text; it parses it and keeps
      // malformed input for tool-owned diagnostics.
      arguments: JSON.stringify(args ?? {}),
    }],
    signal,
    ...(step && { toolSet: {
      view: (scope?: unknown) => new Map([...step.toolSet.view(scope)].filter(([toolName]) => allows(toolName))),
    } }),
    // 0.2.2 reads `toolSet`, 0.2.3 reads `toolStep`; send both (issue #260).
    ...(step?.toolStep ? { toolStep: step.toolStep } : {}),
    ...(agent === undefined ? {} : { agent }),
    // DSH 0.2.1 compatibility (ignored by 0.2.2+).
    callId,
    name,
    arguments: args ?? {},
    ...(isPtc ? { parent: Symbol(callId) } : {}),
  }
}
