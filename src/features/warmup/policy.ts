// Warmup policy: CLI model normalization, per-family model selection, timing
// constants and the pure "which weekly windows are due" planner.
// Zero direct HTTP endpoints or spoofed headers — probes run exclusively via
// the official `agy` CLI binary.
import { extractHttpsActionUrlFromText } from '../../common/action-url.ts'
import { isValidationRequiredText } from '../../common/upstream-refusal.ts'
import { argonSharesGoogleGroup, modelFamilyOf, modelMatches, type FamilyQuotaInfo, type ManagedAccount, type ModelFamily } from '../../common/pool-types.ts'
import { looksLikeTosViolation, type WarmupWindowMode } from '../../common/types.ts'
import { isFamilyCooling } from '../../common/quota-bench.ts'
import { PREFERRED_CLAUDE, PREFERRED_GEMINI_HELIUM, PREFERRED_GEMINI_HYDROGEN, PREFERRED_OPENAI } from '../../common/model-lineup.ts'
import { EFFORT_SUFFIXES } from '../../common/reasoning.ts'
import { quotaDescriptionOmitsFamily } from '../../domain/quota/buckets.ts'

const CLAUDE55_EFFORT_RE = new RegExp(`^(claude-(?:sonnet|opus)-5-5)-(?:${EFFORT_SUFFIXES.join('|')})$`)

/** Normalize a configured or quota-reported model ID into a clean `agy --model` CLI slug. */
export function toCliWarmupModel(model: string): string {
  const clean = model.trim().toLowerCase()
  if (clean === 'gemini-3-flash' || clean === 'gemini-3.8-flash' || clean === 'gemini-3.8-flash-tiered') {
    return PREFERRED_GEMINI_HYDROGEN
  }
  const tieredFlash = clean.match(/^(gemini-3\.\d+-flash)-tiered$/)
  if (tieredFlash?.[1]) return tieredFlash[1]
  if (clean === 'argon' || clean.startsWith('gemini-4-argon-')) return 'gemini-4-argon'
  const claude55 = clean.match(CLAUDE55_EFFORT_RE)
  if (claude55?.[1]) return claude55[1]
  return model.trim()
}

function isWarmupNoiseModel(id: string): boolean {
  const lower = id.trim().toLowerCase()
  return /-sonar$/i.test(lower) || /-image(?:$|-)/i.test(lower) || /-tiered(?:$|-)/i.test(lower)
}

/**
 * True when `quotas.openai` is a mirror of the shared third-party (`anthropic`)
 * quota group rather than an independent OpenAI bucket.
 *
 * Antigravity meters Claude and GPT-OSS under one 3P group (`3p-5h`/`3p-weekly`),
 * so warming `anthropic` already activates the shared window; probing `openai`
 * on top of it double-probes the same bucket (and fails once `gpt-oss-120b-medium`
 * is retired upstream).
 */
export function openaiSharesAnthropicGroup(account: ManagedAccount): boolean {
  const anthropic = account.quotas?.anthropic
  const openai = account.quotas?.openai
  if (!anthropic || !openai) return false
  const desc = (openai.description ?? '').trim().toLowerCase()
  if (desc !== '' && desc.includes('claude')) return true
  const anthDesc = (anthropic.description ?? '').trim().toLowerCase()
  return desc !== '' && desc === anthDesc
}

/**
 * Whether a quota family on `account` should be treated as an active, distinct
 * warmup target (used by both the planner and warmup account-state derivation).
 */
export function isWarmupFamilyActive(
  account: ManagedAccount,
  family: ModelFamily,
  catalogModels?: readonly { id: string }[],
): boolean {
  const quotas = account.quotas ?? {}
  const q = quotas[family]
  if (!q) return false
  // Avoid double-probing the same shared Gemini bucket when Argon is folded into google.
  if (family === 'argon' && argonSharesGoogleGroup(account) && quotas.google !== undefined) return false
  // Quota description explicitly lists only other families (e.g. Claude-only 3P mirrored onto openai).
  if (quotaDescriptionOmitsFamily(family, q.description)) return false
  // Account's own discovered catalog is authoritative for which families this account can run.
  const hasCatalog = Array.isArray(catalogModels) && catalogModels.length > 0
  if (hasCatalog && !catalogModels.some((m) => modelFamilyOf(m.id) === family)) return false
  // Avoid double-probing the shared 3P bucket when anthropic already covers it.
  if (
    family === 'openai'
    && openaiSharesAnthropicGroup(account)
    && quotas.anthropic !== undefined
    && (!hasCatalog || catalogModels.some((m) => modelFamilyOf(m.id) === 'anthropic'))
  ) {
    return false
  }
  return true
}

/** Base slug of the live default Gemini model in `ids`: Helium first, then Hydrogen. */
function liveGeminiDefault(ids: readonly string[]): string | undefined {
  for (const name of ['helium', 'hydrogen']) {
    const live = ids.find((id) => id.toLowerCase().includes(name))
    if (live) return toCliWarmupModel(live.replace(/-(?:low|medium|high|xhigh|max)$/i, ''))
  }
  return undefined
}

/** Select target CLI model for a given family honoring user monitored_models and live account models. */
export function pickWarmupModelForFamily(
  family: ModelFamily,
  monitoredModels: readonly string[] = [],
  account?: ManagedAccount,
  catalogModels?: readonly { id: string }[],
): string {
  const catalogFamilyModels = Array.isArray(catalogModels) && catalogModels.length > 0
    ? catalogModels.map((m) => m.id).filter((id) => modelFamilyOf(id) === family && !isWarmupNoiseModel(id))
    : []

  if (family === 'argon') {
    if (catalogFamilyModels.length > 0) {
      const preferred = monitoredModels.find((m) => catalogFamilyModels.some((c) => modelMatches(m, c)))
      if (preferred) return toCliWarmupModel(preferred)
      const directArgon = catalogFamilyModels.find((id) => id.toLowerCase().includes('gemini-4-argon'))
      return toCliWarmupModel(directArgon ?? catalogFamilyModels[0]!)
    }
    if (account?.quotas?.argon?.models?.length) {
      const m = account.quotas.argon.models.find((x) => x.modelId.includes('argon') && !isWarmupNoiseModel(x.modelId))
      if (m) return toCliWarmupModel(m.modelId)
    }
    return 'gemini-4-argon'
  }
  if (family === 'anthropic') {
    const accountModels = catalogFamilyModels.length > 0
      ? catalogFamilyModels
      : (account?.quotas?.anthropic?.models?.map((m) => m.modelId).filter((id) => !isWarmupNoiseModel(id)) ?? [])
    if (accountModels.length > 0) {
      const preferred = monitoredModels.find((m) => accountModels.some((c) => modelMatches(m, c)))
      if (preferred) return toCliWarmupModel(preferred)

      const sonnet = accountModels.find((m) => m.includes('sonnet'))
      if (sonnet) return toCliWarmupModel(sonnet)

      const anyClaude = accountModels.find((m) => m.toLowerCase().includes('claude'))
      if (anyClaude) return toCliWarmupModel(anyClaude)
    }
    const found = monitoredModels.find((m) => m.toLowerCase().includes('claude'))
    return toCliWarmupModel(found ?? PREFERRED_CLAUDE)
  }
  if (family === 'openai') {
    if (catalogFamilyModels.length > 0) {
      const preferred = monitoredModels.find((m) => catalogFamilyModels.some((c) => modelMatches(m, c)))
      if (preferred) return toCliWarmupModel(preferred)
      return toCliWarmupModel(catalogFamilyModels[0]!)
    }
    const accountModels = account?.quotas?.openai?.models?.map((m) => m.modelId).filter((id) => !isWarmupNoiseModel(id)) ?? []
    const found = monitoredModels.find((m) => m.toLowerCase().includes('gpt'))
    if (found) return toCliWarmupModel(found)
    if (accountModels.length > 0) return toCliWarmupModel(accountModels[0]!)
    return toCliWarmupModel(PREFERRED_OPENAI)
  }
  if (catalogFamilyModels.length > 0) {
    const preferred = monitoredModels.find((m) => {
      const normalized = toCliWarmupModel(m)
      return !normalized.toLowerCase().includes('argon') && catalogFamilyModels.some((c) => modelMatches(normalized, c))
    })
    if (preferred) return toCliWarmupModel(preferred)
    const liveDefault = liveGeminiDefault(catalogFamilyModels)
    if (liveDefault) return liveDefault
    const nonOrchestrator = catalogFamilyModels.find((id) => !id.toLowerCase().includes('orchestrator'))
    return toCliWarmupModel((nonOrchestrator ?? catalogFamilyModels[0]!).replace(/-(?:low|medium|high|xhigh|max)$/i, ''))
  }
  const found = monitoredModels.find((m) => m.toLowerCase().includes('gemini') && !m.toLowerCase().includes('argon'))
  const googleModels = account?.quotas?.google?.models?.map((m) => m.modelId).filter((id) => !isWarmupNoiseModel(id) && !id.toLowerCase().includes('argon')) ?? []
  const liveDefault = liveGeminiDefault(googleModels)
  // Helium is the configured default, so an account whose quota rows list only
  // Hydrogen must not be probed with it: the failure would park the family.
  if (found && !(modelMatches(found, PREFERRED_GEMINI_HELIUM) && liveDefault === PREFERRED_GEMINI_HYDROGEN)) {
    return toCliWarmupModel(found)
  }
  if (liveDefault) return liveDefault
  if (googleModels.length > 0) return toCliWarmupModel(googleModels[0]!.replace(/-(?:low|medium|high|xhigh|max)$/i, ''))
  return toCliWarmupModel(PREFERRED_GEMINI_HELIUM)
}

export interface WarmupResult {
  accountId: string
  alias: string
  email?: string
  model: string
  success: boolean
  status?: number
  error?: string
  durationMs: number
  skipped?: boolean
  skipReason?: string
  terminal?: boolean
  validationRequired?: boolean
}

export const FIVE_H_WINDOW_MS = 5 * 3_600_000
export const SEVEN_DAYS_MS = 7 * 24 * 3_600_000
export const SLIDING_IDLE_TOLERANCE_MS = 2 * 60_000
export const SIX_DAYS_MS = 6 * 24 * 3600 * 1000
export const FOUR_HOURS_MS = 4 * 3600 * 1000
export const THIRTY_DAYS_MS = 30 * 24 * 3600 * 1000
/**
 * A failed probe (429/403/network) must not be retried by the 5-minute
 * scheduler; otherwise one restricted account turns into an endless hammer.
 * Back off for 30 minutes before the next scheduled attempt.
 */
export const FAILURE_BACKOFF_MS = 30 * 60 * 1000

/**
 * A model the CLI reports as retired / unknown / unavailable is not a transient
 * failure: the family is parked for a day instead of being re-probed every
 * 30 minutes (which is 48 probes/day on a model that cannot answer at all).
 */
export const MODEL_UNAVAILABLE_PARK_MS = 24 * 3600 * 1000

/**
 * A "successful" probe does not prove the window started: a probe that never
 * reached the model (e.g. agy stalled on dead MCP servers) leaves the window
 * idle. When the quota keeps sliding after a recorded warmup, the long success
 * cooldown must not hide it for days; retry, but at most this often.
 */
export const SLIDING_IDLE_RETRY_MS = 2 * 3600 * 1000

export function isModelUnavailableError(text: string): boolean {
  return /no longer available|is not available|is retired|unknown model|model not found|not recognized|unsupported model/i.test(text)
}

/** 1.5–3s randomized gap: a metronomic interval is itself a risk-control signal. */
export function warmupDelayMs(): number {
  return 1500 + Math.floor(Math.random() * 1500)
}

/**
 * Gap between two ACCOUNTS in one run.
 *
 * Probing account after account a couple of seconds apart is the single most
 * farm-like shape a warmup can produce: N Google accounts touched from one
 * egress IP inside a minute. Real usage never looks like that, so the gap is
 * minutes, not seconds (30–120s, randomized).
 */
export function warmupAccountGapMs(random: () => number = Math.random): number {
  const min = 30_000
  const spread = 90_000
  return min + Math.floor(random() * spread)
}

/** One family/model the service should probe this run. */
export interface WarmupTarget {
  family: ModelFamily
  model: string
  historyKey: string
  failureKey: string
  window?: 'weekly' | '5h'
  extraHistoryKeys?: string[]
  slidingIdle?: boolean
}

export type WarmupPlan =
  | { kind: 'targets'; targets: WarmupTarget[] }
  | { kind: 'skip'; model: string; reason: string }

/** Build a skipped WarmupResult (disabled / auth / cooldown / nothing due). */
export function skippedWarmupResult(
  account: ManagedAccount,
  model: string,
  reason: string,
  success = false,
): WarmupResult {
  return {
    accountId: account.id,
    alias: account.alias,
    email: account.email,
    model,
    success,
    durationMs: 0,
    skipped: true,
    skipReason: reason,
  }
}

function windowWarmupDue(params: {
  resetIso: string | undefined
  updatedAt: number | undefined
  windowMs: number
  cooldownMs: number
  force: boolean
  ignoreFailureBackoff?: boolean
  now: number
  historyKey: string
  slidingIdle?: boolean
  isCoolingDown(key: string, cooldownMs: number): boolean
  lastRecordedAt?(key: string): number | undefined
}): { shouldWarm: boolean; failureKey: string } {
  const { resetIso, updatedAt, windowMs, cooldownMs, force, ignoreFailureBackoff, now, historyKey, slidingIdle, isCoolingDown, lastRecordedAt } = params
  let shouldWarm = false
  const resetTs = resetIso ? Date.parse(resetIso) : Number.NaN
  const windowExpired = Number.isFinite(resetTs) && now >= resetTs + 15_000
  const lastSuccessAt = lastRecordedAt?.(historyKey)
  // An expired reset boundary invalidates a success recorded BEFORE that reset,
  // allowing expired windows to reactivate promptly on the next tick.
  const expiredSupersedesCooldown =
    windowExpired &&
    lastSuccessAt !== undefined &&
    lastSuccessAt < resetTs + 15_000
  const hasRecentWarmup =
    !ignoreFailureBackoff &&
    !expiredSupersedesCooldown &&
    isCoolingDown(historyKey, cooldownMs)

  if (force) {
    shouldWarm = true
  } else if (hasRecentWarmup && slidingIdle) {
    shouldWarm = !isCoolingDown(historyKey, SLIDING_IDLE_RETRY_MS)
  } else if (!hasRecentWarmup) {
    if (slidingIdle || !resetIso || !Number.isFinite(resetTs) || windowExpired) {
      shouldWarm = true
    } else {
      const anchorMs = typeof updatedAt === 'number' && Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : now
      if (resetTs - anchorMs >= cooldownMs) {
        shouldWarm = true
      }
    }
  }

  const failureKey = `${historyKey}:failed`
  if (shouldWarm && !force && !ignoreFailureBackoff && isCoolingDown(failureKey, FAILURE_BACKOFF_MS)) {
    shouldWarm = false
  }
  return { shouldWarm, failureKey }
}

/**
 * Pure target planner for one account: honors the configured/monitored model
 * list, supports weekly + 5h rolling windows and sliding-idle reset detection,
 * skips families already cooling or not yet due, and falls back to a forced
 * Google probe when a manual/forced run finds no target.
 */
export function planWarmupTargets(params: {
  account: ManagedAccount
  force: boolean
  ignoreFailureBackoff?: boolean
  configuredModels: readonly string[] | undefined
  catalogModels?: readonly { id: string }[]
  windows?: WarmupWindowMode
  slidingIdleKeys?: ReadonlySet<string>
  now: number
  isCoolingDown(key: string, cooldownMs: number): boolean
  lastRecordedAt?(key: string): number | undefined
  hasModelSpecificPark?: (identity: string, family: ModelFamily) => boolean
  lowQuotaCooldown?: boolean
}): WarmupPlan {
  const { account, force, ignoreFailureBackoff, configuredModels, catalogModels, windows = 'weekly', slidingIdleKeys, now, isCoolingDown, lastRecordedAt, hasModelSpecificPark, lowQuotaCooldown = true } = params
  const identity = account.email || account.id

  if (configuredModels !== undefined && configuredModels.length === 0) {
    return { kind: 'skip', model: 'none', reason: 'No warmup models configured' }
  }
  const monitored = configuredModels ?? [PREFERRED_GEMINI_HELIUM, PREFERRED_CLAUDE]
  const quotas = account.quotas ?? {}
  const families = Object.keys(quotas) as ModelFamily[]
  const targets: WarmupTarget[] = []
  const byFamilyModel = new Map<string, WarmupTarget>()
  const checkWeekly = windows === 'weekly' || windows === 'both'
  const check5h = windows === '5h' || windows === 'both'

  for (const fam of families) {
    if (!isWarmupFamilyActive(account, fam, catalogModels)) continue
    const q: FamilyQuotaInfo | undefined = quotas[fam]
    if (!q) continue
    if (!force && isFamilyCooling(account, fam, now, lowQuotaCooldown)) continue
    const model = pickWarmupModelForFamily(fam, monitored, account, catalogModels)
    // Parked: the specific model is gone upstream (see MODEL_UNAVAILABLE_PARK_MS).
    // Switching to another model or clicking manual warmup unblocks immediately;
    // legacy family-only `:parked` entries apply only when no per-model park exists.
    const modelParkKey = `${identity}:${fam}:parked:${model}`
    const familyParkKey = `${identity}:${fam}:parked`
    const isParked = hasModelSpecificPark?.(identity, fam)
      ? isCoolingDown(modelParkKey, MODEL_UNAVAILABLE_PARK_MS)
      : (isCoolingDown(modelParkKey, MODEL_UNAVAILABLE_PARK_MS) || isCoolingDown(familyParkKey, MODEL_UNAVAILABLE_PARK_MS))
    if (!force && !ignoreFailureBackoff && isParked) continue

    if (checkWeekly) {
      const weeklyFrac = q.weeklyFraction
      if (weeklyFrac !== undefined && weeklyFrac >= 0.999) {
        const historyKey = `${identity}:${fam}:weekly`
        const slidingIdle = slidingIdleKeys?.has(historyKey) === true
        const { shouldWarm, failureKey } = windowWarmupDue({
          resetIso: q.weeklyResetTime,
          updatedAt: q.updatedAt,
          windowMs: SEVEN_DAYS_MS,
          cooldownMs: SIX_DAYS_MS,
          force,
          ignoreFailureBackoff,
          now,
          historyKey,
          slidingIdle,
          isCoolingDown,
          lastRecordedAt,
        })
        if (shouldWarm) {
          const target: WarmupTarget = { family: fam, model, historyKey, failureKey, window: 'weekly', ...(slidingIdle ? { slidingIdle: true } : {}) }
          targets.push(target)
          byFamilyModel.set(`${fam}:${model}`, target)
        }
      }
    }

    if (check5h) {
      const fiveHFrac = q.remainingFraction
      if (fiveHFrac !== undefined && fiveHFrac >= 0.999) {
        const historyKey = `${identity}:${fam}:5h`
        const slidingIdle = slidingIdleKeys?.has(historyKey) === true
        const { shouldWarm, failureKey } = windowWarmupDue({
          resetIso: q.resetTime,
          updatedAt: q.updatedAt,
          windowMs: FIVE_H_WINDOW_MS,
          cooldownMs: FOUR_HOURS_MS,
          force,
          ignoreFailureBackoff,
          now,
          historyKey,
          slidingIdle,
          isCoolingDown,
          lastRecordedAt,
        })
        if (shouldWarm) {
          const existing = byFamilyModel.get(`${fam}:${model}`)
          if (existing) {
            existing.extraHistoryKeys = [...(existing.extraHistoryKeys ?? []), historyKey]
            if (slidingIdle) existing.slidingIdle = true
          } else {
            const target: WarmupTarget = { family: fam, model, historyKey, failureKey, window: '5h', ...(slidingIdle ? { slidingIdle: true } : {}) }
            targets.push(target)
            byFamilyModel.set(`${fam}:${model}`, target)
          }
        }
      }
    }
  }

  if (targets.length === 0 && force) {
    const fallbackModel = pickWarmupModelForFamily('google', monitored, account, catalogModels)
    targets.push({
      family: 'google',
      model: fallbackModel,
      historyKey: `${identity}:google:forced:${Math.floor(now / SIX_DAYS_MS)}`,
      failureKey: `${identity}:google:forced:${Math.floor(now / SIX_DAYS_MS)}:failed`,
      window: 'weekly',
    })
  }

  if (targets.length === 0) {
    return { kind: 'skip', model: 'none', reason: 'All weekly quota windows in cooldown or not yet due for reset' }
  }
  return { kind: 'targets', targets }
}

export interface WarmupErrorInfo {
  error: string
  /** Terminal account state (e.g. a TOS ban): quarantine, do not keep probing. */
  terminal: boolean
  appealUrl?: string
  validationUrl?: string
}

/**
 * Classify upstream CLI / JSON errors without truncating critical URLs.
 * Detects both JSON `TOS_VIOLATION` envelopes and CLI warning text
 * (`This service has been disabled in this account for violation of Terms of Service`),
 * as well as temporary `VALIDATION_REQUIRED` challenges.
 */
export function describeWarmupError(status: number, body: string): WarmupErrorInfo {
  const detail = body.trim().slice(0, 2000)
  const parsedActionUrl = extractHttpsActionUrlFromText(body)
  const appealUrl =
    /"appeal_url"\s*:\s*"([^"]+)"/.exec(body)?.[1] ??
    /(https:\/\/forms\.gle\/[A-Za-z0-9_-]+)/.exec(body)?.[1] ??
    (parsedActionUrl?.startsWith('https://forms.gle/') ? parsedActionUrl : undefined)
  const validationUrl =
    (parsedActionUrl && !parsedActionUrl.startsWith('https://forms.gle/') && !parsedActionUrl.startsWith('https://support.google.com/') ? parsedActionUrl : undefined) ??
    /"validation_url"\s*:\s*"([^"]+)"/.exec(body)?.[1] ??
    /(https:\/\/accounts\.google\.com\/[^\s"')]+)/.exec(body)?.[1]
  const terminal = looksLikeTosViolation(body)
  const isValidation = !terminal && isValidationRequiredText(body)
  const suffix = appealUrl
    ? ` Appeal: ${appealUrl}`
    : isValidation && validationUrl
      ? ` Verify: ${validationUrl}`
      : ''
  const prefix = status >= 100 ? `HTTP ${status}: ` : ''
  return {
    error: `${prefix}${detail}${suffix}`.trim(),
    terminal,
    ...(appealUrl ? { appealUrl } : {}),
    ...(validationUrl ? { validationUrl } : {}),
  }
}
