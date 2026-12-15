// One account selection for a turn, with the pool-reset wait made visible
// and transparent billing-tier transition notices.
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { RouteTier } from '../common/pool-types.ts'
import type { PluginConfig } from '../common/types.ts'
import type { AgyGenerateOptions } from '../common/protocol.ts'
import type { AgyAdapterDeps } from './adapter-contract.ts'
import { selectSessionAccount, type AccountSelectionResult } from './account-selection.ts'
import { awaitWithNotices, describePoolResetWait, StatusNoticeBlock } from './notices.ts'

export interface SessionSelectionInput {
  deps: AgyAdapterDeps
  cfg: PluginConfig
  options: AgyGenerateOptions
  model: string
  isAux: boolean
  isCompaction: boolean
  isTitle: boolean
  sessionKey: string
  warnOnce: (key: string, message: string) => void
  noteSessionRouteTier?: (sessionKey: string, tier: RouteTier) => RouteTier | undefined
  noticeBlock?: StatusNoticeBlock
}

function describeTierTransitionNotice(
  result: AccountSelectionResult,
  authMode: PluginConfig['authMode'],
  prevTier: RouteTier | undefined,
): string | null {
  const tier = result.routeTier
  if (!tier) return null
  const label = result.account?.alias || result.account?.email || result.account?.id || 'default'
  const hints = result.bankedResetHints && result.bankedResetHints.length > 0
    ? `（可用重置卡：${result.bankedResetHints.map((h) => `${h.alias} ×${h.count}`).join('、')}）`
    : ''
  if (tier === 'pool_free' && authMode === 'gateway_fallback' && prevTier !== 'pool_free' && (prevTier === 'llm_gateway' || result.routeFallback === true)) {
    return `[agy] 中转站额度已用尽或不可用，当前回合已自动切换至 Google OAuth 账号（${label}；中转站恢复后将自动切回）${hints}。\n`
  }
  if (tier === 'llm_gateway' && authMode === 'gateway_fallback' && prevTier !== undefined && prevTier !== 'llm_gateway') {
    return `[agy] 中转站已恢复可用，当前回合已自动切回中转站（${label}）。\n`
  }
  if (tier === 'pool_credits' && prevTier !== 'pool_credits') {
    return `[agy] 号池免费配额已用尽，当前回合自动启用 AI Credits 兜底（账号：${label}）${hints}。\n`
  }
  if (tier === 'gemini_api_key' && authMode === 'pool_fallback' && prevTier !== 'gemini_api_key') {
    if (result.routeFallback === false) {
      return prevTier !== undefined
        ? `[agy] 当前回合按顺次策略切换至 Gemini API Key（${label}）。\n`
        : null
    }
    return `[agy] 号池可用额度耗尽，当前回合自动切入 Gemini API Key 兜底（${label}；仅限 Gemini 模型，号池重置后将自动切回免费额度）${hints}。\n`
  }
  if (tier === 'pool_free' && (prevTier === 'pool_credits' || prevTier === 'gemini_api_key')) {
    return `[agy] 号池免费配额已恢复，已自动切回账号：${label}。\n`
  }
  return null
}

/** Select the account (and family/model/tier) for this turn, streaming wait & tier-switch notices. */
export async function* selectSessionAccountWithWait(
  input: SessionSelectionInput,
): AsyncGenerator<StreamChunk, AccountSelectionResult, void> {
  const { deps, cfg, options, model, isAux, isCompaction, isTitle, sessionKey, warnOnce, noteSessionRouteTier } = input
  const block = input.noticeBlock ?? new StatusNoticeBlock()
  const ownBlock = input.noticeBlock === undefined
  const poolWait = { resetAt: 0, capMs: 0 }
  const work = selectSessionAccount({
    deps: {
      ...(deps.pool === undefined ? {} : { pool: deps.pool }),
      ...(deps.geminiKeys === undefined ? {} : { geminiKeys: deps.geminiKeys }),
      ...(deps.gateway === undefined ? {} : { gateway: deps.gateway }),
      ...(deps.routingBus === undefined ? {} : { routingBus: deps.routingBus }),
      getConfig: deps.getConfig,
      store: deps.store,
      ...(deps.syncSessionModel === undefined ? {}
        : { syncSessionModel: (id: string, m: string, effort?: string) => deps.syncSessionModel?.(id, m, effort) }),
      ...(deps.refreshQuota === undefined ? {} : { refreshQuota: deps.refreshQuota }),
      poolWaitNotice: (countdownMs: number, capMs: number) => {
        poolWait.resetAt = Date.now() + countdownMs
        poolWait.capMs = capMs
        warnOnce(
          'pool-reset-wait:' + sessionKey,
          `agy pool exhausted; waiting ${Math.ceil(countdownMs / 1000)}s for the next quota/cooldown reset (cap ${Math.ceil(capMs / 1000)}s) before spawning`,
        )
      },
    },
    cfg,
    model,
    isAux,
    allowAuxModelFallback: isCompaction || isTitle,
    sessionKey,
    ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: String(options.reasoningEffort) }),
    ...(options.agyQuotaModel === undefined ? {} : { quotaModel: options.agyQuotaModel }),
    ...(options.agyAvoidAccountIds === undefined ? {} : { avoidAccountIds: options.agyAvoidAccountIds }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
  const result = yield* awaitWithNotices(work, {
    intervalMs: 20_000,
    escalate: 2,
    maxIntervalMs: 120_000,
    notice: (waitedMs) =>
      poolWait.resetAt === 0 ? '' : describePoolResetWait(poolWait.resetAt - Date.now(), poolWait.capMs, waitedMs),
    noticeBlock: block,
  })
  if (!isAux && sessionKey !== '' && result.routeTier) {
    const prevTier = noteSessionRouteTier?.(sessionKey, result.routeTier)
    const notice = describeTierTransitionNotice(result, (result.effectiveCfg ?? cfg).authMode, prevTier)
    if (notice !== null) {
      yield* block.emit(notice)
    }
  }
  if (ownBlock) yield* block.close()
  return result
}
