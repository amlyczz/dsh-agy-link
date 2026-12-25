// Orthogonal media & research orchestration kernel:
// - Enforces the Cost Gate (`resolveBackendWaterfall`) between free subscription
//   tiers (`agy_oauth`, `gemini_app`) and pay-as-you-go `gemini_api_key`.
// - Performs local multi-account rotation within each backend without ever
//   mutating global chat sticky pointers.
// - Trips immediately on `TOS_VIOLATION` (never cascades across accounts/backends).
// - Never silently overflows `UI_SELECTOR_DRIFT` / `TAKEOVER_REQUIRED` into paid API billing.

import type {
  MediaArtifactResult,
  MediaBackendId,
  MediaBackendPreference,
  MediaCapability,
  MediaErrorCode,
} from '../../common/media-capability-types.ts'
import type { AuthMode } from '../../common/routing-types.ts'
import {
  backendCostTier,
  classifyMediaFailure,
  resolveBackendWaterfall,
} from '../../domain/media/index.ts'

export interface MediaCandidate {
  readonly id: string
  readonly alias?: string
}

export interface MediaAttemptOutcome {
  readonly result: MediaArtifactResult
  readonly retryAfterMs?: number
}

export interface MediaBackendAdapter<TReq> {
  readonly id: MediaBackendId
  readonly supportedCapabilities: readonly MediaCapability[]
  isAvailable(capability: MediaCapability): boolean
  listCandidates(capability: MediaCapability, avoidIds: ReadonlySet<string>): readonly MediaCandidate[]
  execute(
    capability: MediaCapability,
    req: TReq,
    candidate: MediaCandidate,
    signal?: AbortSignal,
  ): Promise<MediaAttemptOutcome>
  recordSuccess(candidate: MediaCandidate, capability: MediaCapability): void
  recordFailure(
    candidate: MediaCandidate,
    capability: MediaCapability,
    opts: {
      readonly durationMs: number
      readonly reason: string
      readonly unsupported: boolean
    },
  ): void
}

export interface OrchestratorRunOptions<TReq> {
  readonly capability: MediaCapability
  readonly request: TReq
  readonly authMode: AuthMode
  readonly paidMediaFallback: boolean
  readonly backendOrder: readonly MediaBackendId[]
  readonly explicitBackend?: MediaBackendPreference
  readonly backends: ReadonlyMap<MediaBackendId, MediaBackendAdapter<TReq>>
  readonly maxLocalHops?: number
  readonly signal?: AbortSignal
  readonly log?: (msg: string, level?: 'info' | 'warn') => void
}

function buildBlockedPaidMessage(capability: MediaCapability): string {
  return `No free subscription backend is available for ${capability}, and paid Gemini API Key fallback is disabled by default to prevent unexpected billing. Enable \`paidMediaFallback: true\` (or pass \`backend: "gemini_api_key"\`) to authorize paid Gemini API calls.`
}

function failureResult(
  capability: MediaCapability,
  code: MediaErrorCode,
  error: string,
  startedAt: number,
  attempts: number,
  backend?: MediaBackendId,
  accountId?: string,
): MediaArtifactResult {
  return {
    ok: false,
    capability,
    status: code === 'ABORTED' ? 'cancelled' : 'failed',
    ...(backend ? { backend } : {}),
    ...(accountId ? { accountId } : {}),
    durationMs: Date.now() - startedAt,
    attempts,
    code,
    error,
  }
}

interface BackendRunOutcome {
  readonly completed?: MediaArtifactResult
  readonly lastFailure: MediaArtifactResult | null
  readonly attempts: number
  readonly terminalStop: boolean
  readonly overflowAllowed: boolean
  readonly paidOverflowBlocked: boolean
}

async function runSingleBackendHops<TReq>(opts: {
  readonly backendId: MediaBackendId
  readonly adapter: MediaBackendAdapter<TReq>
  readonly capability: MediaCapability
  readonly request: TReq
  readonly maxHops: number
  readonly startedAt: number
  readonly priorAttempts: number
  readonly signal?: AbortSignal
  readonly log?: (msg: string, level?: 'info' | 'warn') => void
}): Promise<BackendRunOutcome> {
  const { backendId, adapter, capability, request, maxHops, startedAt, signal, log } = opts
  const tried = new Set<string>()
  let attempts = opts.priorAttempts
  let lastFailure: MediaArtifactResult | null = null
  let paidOverflowBlocked = false

  for (let hop = 0; hop < maxHops; hop++) {
    if (signal?.aborted) {
      return {
        completed: failureResult(capability, 'ABORTED', 'Request aborted', startedAt, attempts, backendId),
        lastFailure, attempts, terminalStop: true, overflowAllowed: false, paidOverflowBlocked,
      }
    }
    const cand = adapter.listCandidates(capability, tried)[0]
    if (!cand) break
    tried.add(cand.id)
    attempts += 1

    let outcome: MediaAttemptOutcome
    try {
      outcome = await adapter.execute(capability, request, cand, signal)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      outcome = { result: failureResult(capability, 'EXECUTION_FAILED', msg, startedAt, attempts, backendId, cand.id) }
    }

    if (outcome.result.ok) {
      if (outcome.result.status === 'completed') adapter.recordSuccess(cand, capability)
      return {
        completed: { ...outcome.result, backend: backendId, accountId: outcome.result.accountId ?? cand.id, durationMs: Date.now() - startedAt, attempts },
        lastFailure, attempts, terminalStop: true, overflowAllowed: false, paidOverflowBlocked,
      }
    }

    const code = outcome.result.code ?? 'EXECUTION_FAILED'
    const errMsg = outcome.result.error ?? `${backendId} failed (${code})`
    const disp = classifyMediaFailure(code, errMsg, outcome.retryAfterMs)
    lastFailure = { ...outcome.result, code: disp.code, backend: backendId, accountId: cand.id, durationMs: Date.now() - startedAt, attempts }

    if (disp.coolCapabilityBucket || disp.markCapabilityUnsupported) {
      adapter.recordFailure(cand, capability, {
        durationMs: disp.suggestedCooldownMs ?? 15 * 60_000,
        reason: errMsg,
        unsupported: disp.markCapabilityUnsupported,
      })
    }
    if (disp.terminalTrip) {
      log?.(`[media] ${capability} terminal TOS_VIOLATION on ${backendId}/${cand.id}; halting retries`, 'warn')
      return { completed: lastFailure, lastFailure, attempts, terminalStop: true, overflowAllowed: false, paidOverflowBlocked: true }
    }
    if (!disp.allowPaidOverflow) paidOverflowBlocked = true
    if (!disp.rotateAccount) {
      return { lastFailure, attempts, terminalStop: !disp.overflowBackend, overflowAllowed: disp.overflowBackend, paidOverflowBlocked }
    }
  }
  return { lastFailure, attempts, terminalStop: false, overflowAllowed: true, paidOverflowBlocked }
}

/**
 * Execute a media or research request across the Cost-Gated backend waterfall
 * with per-backend local multi-account rotation and per-capability bucket isolation.
 */
export async function runWithMediaWaterfall<TReq>(
  opts: OrchestratorRunOptions<TReq>,
): Promise<MediaArtifactResult> {
  const startedAt = Date.now()
  const available = new Set<MediaBackendId>()
  for (const [id, adapter] of opts.backends) {
    if (adapter.supportedCapabilities.includes(opts.capability) && adapter.isAvailable(opts.capability)) {
      available.add(id)
    }
  }

  const plan = resolveBackendWaterfall({
    capability: opts.capability,
    authMode: opts.authMode,
    paidMediaFallback: opts.paidMediaFallback,
    configuredOrder: opts.backendOrder,
    ...(opts.explicitBackend ? { explicitBackend: opts.explicitBackend } : {}),
    availableBackends: available,
  })

  if (plan.permitted.length === 0) {
    if (plan.reason === 'PAID_FALLBACK_BLOCKED') {
      return failureResult(opts.capability, 'PAID_FALLBACK_BLOCKED', buildBlockedPaidMessage(opts.capability), startedAt, 0)
    }
    return failureResult(
      opts.capability,
      'NO_BACKEND',
      `No configured backend can serve ${opts.capability}. Enable Gemini App (with an active account) or configure a Gemini API Key.`,
      startedAt,
      0,
    )
  }

  const maxHops = Math.min(Math.max(1, opts.maxLocalHops ?? 16), 16)
  let totalAttempts = 0
  let lastFailure: MediaArtifactResult | null = null
  let blockPaidOverflow = false

  for (const backendId of plan.permitted) {
    if (opts.signal?.aborted) {
      return failureResult(opts.capability, 'ABORTED', 'Request aborted', startedAt, totalAttempts)
    }
    if (blockPaidOverflow && backendCostTier(backendId) === 'paid_api') break
    const adapter = opts.backends.get(backendId)
    if (!adapter) continue

    const hopRes = await runSingleBackendHops({
      backendId,
      adapter,
      capability: opts.capability,
      request: opts.request,
      maxHops,
      startedAt,
      priorAttempts: totalAttempts,
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.log ? { log: opts.log } : {}),
    })
    totalAttempts = hopRes.attempts
    if (hopRes.lastFailure) lastFailure = hopRes.lastFailure
    if (hopRes.paidOverflowBlocked) blockPaidOverflow = true
    if (hopRes.completed) return hopRes.completed
    if (hopRes.terminalStop || !hopRes.overflowAllowed) {
      return lastFailure ?? failureResult(opts.capability, 'EXECUTION_FAILED', `${backendId} failed`, startedAt, totalAttempts, backendId)
    }
  }

  if (plan.blockedPaidBackends.length > 0 && !blockPaidOverflow && lastFailure) {
    return {
      ...lastFailure,
      code: 'PAID_FALLBACK_BLOCKED',
      error: `${lastFailure.error ?? 'Subscription pool exhausted'}. ${buildBlockedPaidMessage(opts.capability)}`,
    }
  }
  return lastFailure ?? failureResult(opts.capability, 'NO_ACCOUNT', `No eligible account available for ${opts.capability}`, startedAt, totalAttempts)
}
