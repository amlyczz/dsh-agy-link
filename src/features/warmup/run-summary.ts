// Run-level summary & post-warmup staggered quota refresh helpers extracted from WarmupService.
import type { ManagedAccount } from '../../common/pool-types.ts'
import { isAccountCriticalAuth } from '../../common/quota-bench.ts'
import type { WarmupAccountSummary, WarmupLastRunSnapshot } from '../../common/warmup-types.ts'
import { warmupDelayMs, type WarmupResult } from './policy.ts'

export const MAX_RECENT_HISTORY = 50

export function summarizeWarmupRun(
  scope: 'all' | string,
  startedAt: number,
  results: readonly WarmupResult[],
): WarmupLastRunSnapshot {
  const byAccount = new Map<string, WarmupAccountSummary>()
  let succeeded = 0
  let skipped = 0
  let failed = 0
  for (const r of results) {
    let entry = byAccount.get(r.accountId)
    if (!entry) {
      entry = {
        accountId: r.accountId,
        alias: r.alias || r.email || r.accountId,
        probed: 0,
        succeeded: 0,
        skipped: 0,
        failed: 0,
      }
      byAccount.set(r.accountId, entry)
    }
    if (r.skipped) {
      entry.skipped += 1
      skipped += 1
      if (entry.probed === 0 && !entry.skipReason && r.skipReason) {
        entry.skipReason = r.skipReason
      }
    } else if (r.success) {
      entry.probed += 1
      entry.succeeded += 1
      succeeded += 1
      delete entry.skipReason
    } else {
      entry.probed += 1
      entry.failed += 1
      failed += 1
      delete entry.skipReason
      if (r.error) entry.lastError = r.error
    }
  }
  return {
    scope,
    startedAt,
    finishedAt: Date.now(),
    succeeded,
    skipped,
    failed,
    accounts: [...byAccount.values()],
  }
}

export async function refreshWarmedAccountsStaggered(opts: {
  accountIds: readonly string[]
  getAccount: (id: string) => ManagedAccount | undefined
  refreshQuota?: (acc: ManagedAccount, force: boolean) => Promise<unknown>
  pause: (ms: number) => Promise<void>
}): Promise<void> {
  const { accountIds, getAccount, refreshQuota, pause } = opts
  if (typeof refreshQuota !== 'function') return
  const unique = [...new Set(accountIds)]
  for (let i = 0; i < unique.length; i++) {
    const acc = getAccount(unique[i]!)
    if (acc && acc.enabled && !isAccountCriticalAuth(acc) && acc.quotaUnavailable?.reason !== 'tos_violation') {
      await refreshQuota(acc, false).catch(() => undefined)
    }
    if (i < unique.length - 1) {
      await pause(warmupDelayMs())
    }
  }
}
