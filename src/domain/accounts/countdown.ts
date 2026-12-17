// Reset countdowns and old-log sweeping for AccountPoolManager.
// Extracted so pure countdown queries and filesystem log retention stay
// self-contained and keep AccountPoolManager well within the file budget.
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { sweepDirAsync, type SweepRun } from '../../common/dir-sweep.ts'
import { baseModelSlug, effectiveFamilyCooldown, effectiveFamilyQuota, type ManagedAccount, type ModelFamily } from '../../common/pool-types.ts'
import { is5hQuotaBenched, isWeeklyQuotaBenched, effectiveQuotaGateClearedAt, isAccountCriticalAuth } from '../../common/quota-bench.ts'
import { LOW_QUOTA_5H, LOW_QUOTA_WEEKLY } from './selection.ts'

/** Get countdown in milliseconds until the earliest account in cooldown resets. */
export function earliestResetCountdown(
  accounts: readonly ManagedAccount[],
  family: ModelFamily,
  now = Date.now(),
): number | null {
  let earliest: number | null = null
  for (const acc of accounts) {
    if (!acc.enabled) continue
    const cd = effectiveFamilyCooldown(acc, family)
    if (cd && cd.cooldownUntil > now && (earliest === null || cd.cooldownUntil < earliest)) {
      earliest = cd.cooldownUntil
    }
  }
  return earliest !== null ? Math.max(0, earliest - now) : null
}

/**
 * Earliest moment ANY enabled account could serve `family` again: the sooner
 * of a cooldown expiry and a quota-window reset.
 */
export function earliestAvailableCountdown(
  accounts: readonly ManagedAccount[],
  family: ModelFamily,
  now = Date.now(),
  model?: string,
  lowQuotaCooldown = true,
): number | null {
  let earliest: number | null = null
  const bump = (at: number | null): void => {
    if (at === null || Number.isNaN(at) || at <= now) return
    if (earliest === null || at < earliest) earliest = at
  }
  const parseFutureReset = (iso: string | undefined): number | null => {
    if (typeof iso !== 'string' || iso === '') return null
    const ms = Date.parse(iso)
    return !Number.isNaN(ms) && ms > now ? ms : null
  }
  const slug = model ? baseModelSlug(model) : ''
  for (const acc of accounts) {
    if (!acc.enabled || isAccountCriticalAuth(acc)) continue
    let accountUnblockAt: number | null = null
    let indefiniteBlock = false
    const requireAtLeast = (ms: number | null): void => {
      if (ms === null) {
        indefiniteBlock = true
        return
      }
      if (accountUnblockAt === null || ms > accountUnblockAt) accountUnblockAt = ms
    }
    const cd = effectiveFamilyCooldown(acc, family)
    if (cd && cd.cooldownUntil > now) requireAtLeast(cd.cooldownUntil)
    if (slug !== '') {
      const mcd = acc.modelCooldowns?.[slug]
      if (mcd && mcd.cooldownUntil > now) requireAtLeast(mcd.cooldownUntil)
    }
    const quota = effectiveFamilyQuota(acc, family)
    const clearedAt = effectiveQuotaGateClearedAt(acc, family)
    if (is5hQuotaBenched(quota, clearedAt, now, lowQuotaCooldown)) {
      requireAtLeast(parseFutureReset(quota?.resetTime))
    }
    if (isWeeklyQuotaBenched(quota, clearedAt, now, lowQuotaCooldown)) {
      requireAtLeast(parseFutureReset(quota?.weeklyResetTime))
    }
    if (!indefiniteBlock && accountUnblockAt !== null) bump(accountUnblockAt)
  }
  return earliest !== null ? Math.max(0, (earliest as number) - now) : null
}

function agyLogDirs(accounts: readonly ManagedAccount[], systemHome: string, extraLogDirs: readonly string[]): string[] {
  const dirs = [join(systemHome, '.gemini', 'antigravity-cli', 'log')]
  for (const acc of accounts) {
    if (acc.dir) dirs.push(join(acc.dir, '.gemini', 'antigravity-cli', 'log'))
  }
  return [...dirs, ...extraLogDirs]
}

const isAgyLog = (name: string): boolean => name.endsWith('.log') && (name.startsWith('cli-') || name.startsWith('acp-'))

/** Non-blocking {@link sweepOldAgyLogs} for the deferred maintenance pass; stops when `run` does. */
export async function sweepOldAgyLogsAsync(
  accounts: readonly ManagedAccount[],
  systemHome: string,
  maxDays: number,
  now: number,
  extraLogDirs: readonly string[],
  run: SweepRun,
): Promise<number> {
  const maxAgeMs = Math.max(1, maxDays) * 86_400_000
  let removed = 0
  for (const dir of agyLogDirs(accounts, systemHome, extraLogDirs)) {
    if (run.stopped) break
    removed += await sweepDirAsync(dir, run, { matches: isAgyLog, expired: (st) => now - st.mtimeMs > maxAgeMs })
  }
  return removed
}

/**
 * Sweep `cli-*.log` files older than `maxDays` across managed account homes
 * plus the system `~/.gemini/antigravity-cli/log` directory.
 *
 * `extraLogDirs` carries directories outside those homes — the plugin's own
 * `logs/` directory holding the `acp-*.log` files the ACP transport asks agy
 * to write (`--log-file`). They follow the same retention window so a long
 * lived persistent session cannot accumulate logs forever.
 */
export function sweepOldAgyLogs(
  accounts: readonly ManagedAccount[],
  systemHome: string,
  maxDays = 7,
  now = Date.now(),
  extraLogDirs: readonly string[] = [],
): number {
  const maxAgeMs = Math.max(1, maxDays) * 86_400_000
  let removed = 0
  for (const logDir of agyLogDirs(accounts, systemHome, extraLogDirs)) {
    if (!existsSync(logDir)) continue
    try {
      for (const f of readdirSync(logDir)) {
        if (!f.endsWith('.log')) continue
        if (!f.startsWith('cli-') && !f.startsWith('acp-')) continue
        const fp = join(logDir, f)
        try {
          const st = statSync(fp)
          if (now - st.mtimeMs > maxAgeMs) {
            rmSync(fp, { force: true })
            removed++
          }
        } catch {
          // Ignore file error
        }
      }
    } catch {
      // Ignore dir error
    }
  }
  return removed
}
