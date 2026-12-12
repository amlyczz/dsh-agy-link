// Pure derivation of per-account warmup states (unactivated sliding-idle windows
// and latest warmup outcome) exposed via WarmupService.status().
import type { ManagedAccount, ModelFamily } from '../../common/pool-types.ts'
import { isAccountCriticalAuth, isFamilyCooling } from '../../common/quota-bench.ts'
import type { WarmupWindowMode } from '../../common/types.ts'
import type { WarmupAccountState } from '../../common/warmup-types.ts'
import {
  FIVE_H_WINDOW_MS,
  FOUR_HOURS_MS,
  isWarmupFamilyActive,
  SEVEN_DAYS_MS,
  SIX_DAYS_MS,
  SLIDING_IDLE_TOLERANCE_MS,
} from './policy.ts'

const TWENTY_FOUR_HOURS_MS = 24 * 3_600_000

const FAMILIES: readonly ModelFamily[] = ['google', 'argon', 'anthropic', 'openai']

export interface AccountWarmupOutcome {
  status: 'ok' | 'skipped' | 'failed'
  at: number
  error?: string
  skipReason?: string
}

export function summarizeAccountOutcome(results: readonly { skipped?: boolean; success?: boolean; error?: string; skipReason?: string }[], at: number): AccountWarmupOutcome | undefined {
  if (results.length === 0) return undefined
  const failed = results.find((r) => !r.skipped && !r.success)
  if (failed) {
    return { status: 'failed', at, ...(failed.error ? { error: failed.error } : {}) }
  }
  if (results.some((r) => !r.skipped && r.success)) {
    return { status: 'ok', at }
  }
  const skipped = results.find((r) => r.skipped)
  if (skipped) {
    return { status: 'skipped', at, ...(skipped.skipReason ? { skipReason: skipped.skipReason } : {}) }
  }
  return undefined
}

function isWindowSlidingIdle(params: {
  fraction: number | undefined
  resetIso: string | undefined
  updatedAt: number | undefined
  windowMs: number
  cooldownMs: number
  historyKey: string
  slidingIdleKeys: ReadonlySet<string>
  historyEntries: ReadonlyMap<string, number>
  now: number
}): boolean {
  const { fraction, resetIso, updatedAt, windowMs, cooldownMs, historyKey, slidingIdleKeys, historyEntries, now } = params
  if (typeof fraction !== 'number' || !Number.isFinite(fraction) || fraction < 0.999) return false
  if (slidingIdleKeys.has(historyKey)) return true
  if (!resetIso) return true
  const resetTs = Date.parse(resetIso)
  if (!Number.isFinite(resetTs)) return true
  const anchorMs = typeof updatedAt === 'number' && Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : now
  if (resetTs - anchorMs >= windowMs - SLIDING_IDLE_TOLERANCE_MS) {
    const lastSuccessAt = historyEntries.get(historyKey)
    if (lastSuccessAt === undefined || now - lastSuccessAt >= cooldownMs) {
      return true
    }
  }
  return false
}

function unactivatedWindowsForAccount(
  account: ManagedAccount,
  slidingIdleKeys: ReadonlySet<string>,
  historyEntries: ReadonlyMap<string, number>,
  now: number,
  catalogModels?: readonly { id: string }[],
  lowQuotaCooldown = true,
): string[] {
  if (!account.enabled || isAccountCriticalAuth(account)) return []
  const identity = account.email || account.id
  const out: string[] = []
  for (const fam of FAMILIES) {
    if (!isWarmupFamilyActive(account, fam, catalogModels)) continue
    if (isFamilyCooling(account, fam, now, lowQuotaCooldown)) continue
    const q = account.quotas?.[fam]
    if (!q) continue
    if (isWindowSlidingIdle({
      fraction: q.remainingFraction,
      resetIso: q.resetTime,
      updatedAt: q.updatedAt,
      windowMs: FIVE_H_WINDOW_MS,
      cooldownMs: FOUR_HOURS_MS,
      historyKey: `${identity}:${fam}:5h`,
      slidingIdleKeys,
      historyEntries,
      now,
    })) {
      out.push(`${fam}:5h`)
    }
    if (isWindowSlidingIdle({
      fraction: q.weeklyFraction,
      resetIso: q.weeklyResetTime,
      updatedAt: q.updatedAt,
      windowMs: SEVEN_DAYS_MS,
      cooldownMs: SIX_DAYS_MS,
      historyKey: `${identity}:${fam}:weekly`,
      slidingIdleKeys,
      historyEntries,
      now,
    })) {
      out.push(`${fam}:weekly`)
    }
  }
  return out
}

function historyDerivedOutcome(
  account: ManagedAccount,
  historyEntries: ReadonlyMap<string, number>,
  now: number,
  catalogModels?: readonly { id: string }[],
): AccountWarmupOutcome | undefined {
  const identity = account.email || account.id
  const prefix = `${identity}:`
  let latestSuccessAt: number | undefined
  let latestFailAt: number | undefined

  for (const [key, ts] of historyEntries.entries()) {
    if (!key.startsWith(prefix)) continue
    const suffix = key.slice(prefix.length)
    const isFailKey = suffix.endsWith(':parked') || suffix.includes(':parked:') || suffix.endsWith(':failed')
    if (isFailKey) {
      const famPrefix = suffix.split(':')[0] as ModelFamily
      if (FAMILIES.includes(famPrefix) && !isWarmupFamilyActive(account, famPrefix, catalogModels)) {
        continue
      }
      if (now - ts < TWENTY_FOUR_HOURS_MS && (latestFailAt === undefined || ts > latestFailAt)) {
        latestFailAt = ts
      }
    } else if (now - ts < SEVEN_DAYS_MS) {
      if (latestSuccessAt === undefined || ts > latestSuccessAt) {
        latestSuccessAt = ts
      }
    }
  }

  if (latestFailAt !== undefined && (latestSuccessAt === undefined || latestFailAt >= latestSuccessAt)) {
    return { status: 'failed', at: latestFailAt }
  }
  if (latestSuccessAt !== undefined && now - latestSuccessAt < TWENTY_FOUR_HOURS_MS) {
    return { status: 'ok', at: latestSuccessAt }
  }
  return undefined
}

export function deriveWarmupAccountStates(params: {
  accounts: readonly ManagedAccount[]
  slidingIdleKeys: ReadonlySet<string>
  historyEntries: ReadonlyMap<string, number>
  outcomes: ReadonlyMap<string, AccountWarmupOutcome>
  catalogModelsFor?: (accountId: string) => readonly { id: string }[] | undefined
  now?: number
  lowQuotaCooldown?: boolean
}): Record<string, WarmupAccountState> {
  const { accounts, slidingIdleKeys, historyEntries, outcomes, catalogModelsFor, now = Date.now(), lowQuotaCooldown = true } = params
  const states: Record<string, WarmupAccountState> = {}
  for (const acc of accounts) {
    const catalogModels = catalogModelsFor?.(acc.id)
    const unactivated = unactivatedWindowsForAccount(acc, slidingIdleKeys, historyEntries, now, catalogModels, lowQuotaCooldown)
    const outcome = outcomes.get(acc.id) ?? historyDerivedOutcome(acc, historyEntries, now, catalogModels)
    if (unactivated.length === 0 && !outcome) continue
    states[acc.id] = {
      ...(unactivated.length > 0 ? { unactivatedWindows: unactivated } : {}),
      ...(outcome ? {
        lastStatus: outcome.status,
        lastAt: outcome.at,
        ...(outcome.error ? { lastError: outcome.error } : {}),
        ...(outcome.skipReason ? { skipReason: outcome.skipReason } : {}),
      } : {}),
    }
  }
  return states
}
