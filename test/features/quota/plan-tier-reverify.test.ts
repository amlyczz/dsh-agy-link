// A plan tier that `agy acp` once verified used to be final until a MANUAL
// sync: every later background poll skipped the probe because the source was
// already 'acp'. An account upgraded from Pro to Ultra therefore kept its Pro
// badge indefinitely (issue #250) — the background refresh runs hourly, but
// none of those runs ever asked again.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { AccountPlanTier } from '../../../src/common/pool-types.ts'
import { AccountPoolManager } from '../../../src/host/pool.ts'
import { refreshAccountQuotaPipeline, type QuotaRefreshDeps } from '../../../src/features/quota/refresh.ts'
import { ACP_TIER_FAIL_RETRY_MS, ACP_TIER_REVERIFY_MS, createPlanTierReverify } from '../../../src/host/plan-tier-reverify.ts'

/** The pipeline serves a snapshot younger than 10s from cache; a later poll must get past it. */
function ageSnapshot(pool: AccountPoolManager, accId: string): void {
  const quotas = pool.getAccount(accId)?.quotas
  for (const family of Object.keys(quotas ?? {})) {
    const q = quotas?.[family as keyof typeof quotas]
    if (q) q.updatedAt = Date.now() - 60_000
  }
}

function makeDeps(pool: AccountPoolManager, accId: string, acpResult: () => Promise<AccountPlanTier | null>, reverify?: (id: string) => boolean): QuotaRefreshDeps {
  const acc = pool.getAccount(accId)!
  return {
    pool,
    shouldUseCli: () => true,
    readCliUsageFamilies: async () => ({
      google: {
        remainingFraction: 0.99,
        resetTime: new Date(Date.now() + 3_600_000).toISOString(),
        weeklyFraction: 0.99,
        weeklyResetTime: new Date(Date.now() + 5 * 86_400_000).toISOString(),
        description: 'Models within this group: Gemini 4 Neon, Gemini 4 Argon',
        updatedAt: Date.now(),
      },
    }),
    lastCliUsageGroups: () => [
      {
        name: 'Gemini Models',
        description: 'Models within this group: Gemini 4 Neon, Gemini 4 Argon',
        buckets: [
          { id: 'gemini-5h', window: '5h', remainingFraction: 0.99 },
          { id: 'gemini-weekly', window: 'weekly', remainingFraction: 0.99 },
        ],
      },
    ],
    readCliPlanTier: async () => acpResult(),
    ...(reverify === undefined ? {} : { planTierReverifyDue: () => reverify(accId) }),
    getValidAccessToken: async () => null,
    proxyFor: () => undefined,
    fetchUserInfo: async () => null,
    fetchQuotaSummary: async () => null,
    fetchAvailableModels: async () => null,
    fetchUserQuota: async () => null,
    getTokenFilePath: () => join(acc.dir ?? tmpdir(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
    detectEmailFromLogs: () => 'q99@gmail.com',
    readPrimaryCredential: () => null,
    writePrimaryCredential: () => true,
    credentialFingerprint: () => null,
  } as QuotaRefreshDeps
}

test('an ACP-verified account is re-verified on a background poll once the re-verify window has elapsed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-tier-reverify-'))
  try {
    const pool = new AccountPoolManager(dir)
    const acc = pool.createAccountSlot('q99')
    pool.updateAccountQuotas(acc.id, { google: { remainingFraction: 1, weeklyFraction: 1, description: 'Gemini 4 Neon, Gemini 4 Argon' } }, 'q99@gmail.com')
    let answer: 'ultra' | 'pro' | null = 'pro'
    let probes = 0
    let due = false
    const deps = () => makeDeps(pool, acc.id, async () => { probes += 1; return answer }, () => due)

    // First poll: unverified paid account → probed, verified as Pro.
    await refreshAccountQuotaPipeline(deps(), pool.getAccount(acc.id)!, false)
    assert.equal(probes, 1)
    assert.equal(pool.getAccount(acc.id)?.planTier, 'pro')
    assert.equal(pool.getAccount(acc.id)?.planTierSource, 'acp')

    // The account is upgraded. While the window is still fresh the background
    // poll keeps skipping the probe (no extra process per hourly poll).
    answer = 'ultra'
    ageSnapshot(pool, acc.id)
    await refreshAccountQuotaPipeline(deps(), pool.getAccount(acc.id)!, false)
    assert.equal(probes, 1, 'a fresh verification is not re-probed on every poll')
    assert.equal(pool.getAccount(acc.id)?.planTier, 'pro')

    // Once the window elapses, the very next background poll asks again and
    // the badge follows the subscription (issue #250) — no manual sync needed.
    due = true
    ageSnapshot(pool, acc.id)
    await refreshAccountQuotaPipeline(deps(), pool.getAccount(acc.id)!, false)
    assert.equal(probes, 2)
    assert.equal(pool.getAccount(acc.id)?.planTier, 'ultra')
    assert.equal(pool.getAccount(acc.id)?.planTierSource, 'acp')
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
  }
})

test('a failed re-verification leaves the verified tier alone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-tier-reverify-fail-'))
  try {
    const pool = new AccountPoolManager(dir)
    const acc = pool.createAccountSlot('q99')
    pool.updateAccountQuotas(acc.id, { google: { remainingFraction: 1, weeklyFraction: 1, description: 'Gemini 4 Neon, Gemini 4 Argon' } }, 'q99@gmail.com')
    await refreshAccountQuotaPipeline(makeDeps(pool, acc.id, async () => 'ultra'), pool.getAccount(acc.id)!, false)
    assert.equal(pool.getAccount(acc.id)?.planTier, 'ultra')
    // The probe dies (network, agy missing): null must not demote the badge.
    ageSnapshot(pool, acc.id)
    await refreshAccountQuotaPipeline(makeDeps(pool, acc.id, async () => null, () => true), pool.getAccount(acc.id)!, false)
    assert.equal(pool.getAccount(acc.id)?.planTier, 'ultra')
    assert.equal(pool.getAccount(acc.id)?.planTierSource, 'acp')
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
  }
})

test('createPlanTierReverify: one window per account, refreshed by every success', () => {
  assert.equal(ACP_TIER_REVERIFY_MS, 24 * 60 * 60_000, 'a day: upgrades show within one, polls stay cheap')
  const due = createPlanTierReverify(() => 1_000_000)
  assert.equal(due('a'), true, 'never verified: due')
  due.markVerified('a')
  assert.equal(due('a'), false, 'just verified: not due')
  assert.equal(due('b'), true, 'per account')
  let now = 1_000_000
  const clocked = createPlanTierReverify(() => now)
  clocked.markVerified('a')
  now += ACP_TIER_REVERIFY_MS - 1
  assert.equal(clocked('a'), false)
  now += 1
  assert.equal(clocked('a'), true, 'due exactly at the window boundary')
  clocked.forget('a')
  assert.equal(clocked('a'), true, 'a removed account is not remembered forever')

  assert.equal(ACP_TIER_FAIL_RETRY_MS, 6 * 60 * 60_000)
  clocked.markFailed('a')
  assert.equal(clocked.isSuppressed('a'), true, 'failed probe enters per-account negative cache')
  now += ACP_TIER_FAIL_RETRY_MS - 1
  assert.equal(clocked.isSuppressed('a'), true)
  now += 1
  assert.equal(clocked.isSuppressed('a'), false, 'per-account negative cache expires after backoff window')

  clocked.markFailed('a')
  clocked.markVerified('a')
  assert.equal(clocked.isSuppressed('a'), false, 'successful verification clears failure backoff')
  assert.equal(clocked.verifiedInProcess('a'), true)

  clocked.markUnsupported('agy|1.4.0')
  assert.equal(clocked.isSuppressed('b', 'agy|1.4.0'), true, 'capability negative cache suppresses other accounts on same CLI')
  assert.equal(clocked.isSuppressed('b', 'agy|1.5.18'), false, 'upgraded CLI capability key is not suppressed')
  clocked.markVerified('a', 'agy|1.4.0')
  assert.equal(clocked.isSuppressed('b', 'agy|1.4.0'), false, 'successful probe clears stale capability suppression')
})

test('consecutive background polls returning null probe ACP only once; force bypasses negative cache', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-tier-neg-cache-'))
  try {
    const pool = new AccountPoolManager(dir)
    const acc = pool.createAccountSlot('starter')
    pool.updateAccountQuotas(acc.id, { google: { weeklyFraction: 0.99 } }, 'starter@example.com')

    let now = 10_000_000
    const reverify = createPlanTierReverify(() => now)
    let probes = 0
    let answer: 'plus' | null = null

    const buildDeps = (): QuotaRefreshDeps => ({
      ...makeDeps(pool, acc.id, async () => {
        probes += 1
        return answer
      }),
      readCliUsageFamilies: async () => ({
        google: {
          weeklyFraction: 0.99,
          weeklyResetTime: new Date(Date.now() + 5 * 86_400_000).toISOString(),
          description: 'Models within this group: Gemini 4 Hydrogen',
          updatedAt: Date.now(),
        },
      }),
      lastCliUsageGroups: () => [
        {
          name: 'Gemini Models',
          description: 'Models within this group: Gemini 4 Hydrogen',
          buckets: [{ id: 'gemini-weekly', window: 'weekly', remainingFraction: 0.99 }],
        },
      ],
      planTierReverifyDue: (a) => reverify(a.id, a.planTierVerifiedAt),
      planTierProbeSuppressed: (a) => reverify.isSuppressed(a.id, 'agy|1.5.18'),
      planTierVerifiedInProcess: (a) => reverify.verifiedInProcess(a.id),
      notePlanTierProbeFailed: (a) => reverify.markFailed(a.id),
    })

    // Poll 1 (background): unverified account probes ACP once -> returns null -> enters negative cache.
    await refreshAccountQuotaPipeline(buildDeps(), pool.getAccount(acc.id)!, false)
    assert.equal(probes, 1)
    assert.equal(pool.getAccount(acc.id)?.planTier, 'free')
    assert.equal(pool.getAccount(acc.id)?.planTierSource, undefined)

    // Poll 2 (background, 1 hour later): negative cache suppresses repeat ACP probe.
    now += 60 * 60_000
    ageSnapshot(pool, acc.id)
    await refreshAccountQuotaPipeline(buildDeps(), pool.getAccount(acc.id)!, false)
    assert.equal(probes, 1, 'second consecutive background poll must NOT re-probe ACP during negative cache')

    // Manual sync (force = true) bypasses negative cache immediately.
    answer = 'plus'
    ageSnapshot(pool, acc.id)
    await refreshAccountQuotaPipeline(buildDeps(), pool.getAccount(acc.id)!, true)
    assert.equal(probes, 2, 'force=true bypasses negative cache')
    assert.equal(pool.getAccount(acc.id)?.planTier, 'plus')
    assert.equal(pool.getAccount(acc.id)?.planTierSource, 'acp')
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
  }
})

test('legacy ACP pro account with Hydrogen-only /usage and no 3P triggers one-time migration to pro-trial', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-legacy-pro-trial-'))
  try {
    const pool = new AccountPoolManager(dir)
    const acc = pool.createAccountSlot('legacy-trial')
    // Persisted by an older release as ACP 'pro' verified 1 hour ago (reverify window NOT elapsed).
    pool.setAccountPlanTier(acc.id, 'pro', 'acp')
    pool.updateAccountQuotas(acc.id, { google: { remainingFraction: 1, weeklyFraction: 0.99 } }, 'trial@example.com')

    const reverify = createPlanTierReverify(() => Date.now())
    let probes = 0
    const buildDeps = (acpAnswer: 'pro-trial' | 'pro'): QuotaRefreshDeps => ({
      ...makeDeps(pool, acc.id, async () => {
        probes += 1
        reverify.markVerified(acc.id)
        return acpAnswer
      }),
      readCliUsageFamilies: async () => ({
        google: {
          remainingFraction: 1,
          resetTime: new Date(Date.now() + 4.99 * 3_600_000).toISOString(),
          weeklyFraction: 0.99,
          weeklyResetTime: new Date(Date.now() + 5 * 86_400_000).toISOString(),
          description: 'Models within this group: Gemini 4 Hydrogen',
          updatedAt: Date.now(),
        },
      }),
      lastCliUsageGroups: () => [
        {
          name: 'Gemini Models',
          description: 'Models within this group: Gemini 4 Hydrogen',
          buckets: [
            { id: 'gemini-5h', window: '5h', remainingFraction: 1, resetTime: new Date(Date.now() + 4.99 * 3_600_000).toISOString() },
            { id: 'gemini-weekly', window: 'weekly', remainingFraction: 0.99 },
          ],
        },
      ],
      planTierReverifyDue: () => false,
      planTierProbeSuppressed: (a) => reverify.isSuppressed(a.id),
      planTierVerifiedInProcess: (a) => reverify.verifiedInProcess(a.id),
      notePlanTierProbeFailed: (a) => reverify.markFailed(a.id),
    })

    // First background poll migrates legacy 'pro' -> 'pro-trial' without waiting 24h.
    ageSnapshot(pool, acc.id)
    await refreshAccountQuotaPipeline(buildDeps('pro-trial'), pool.getAccount(acc.id)!, false)
    assert.equal(probes, 1)
    assert.equal(pool.getAccount(acc.id)?.planTier, 'pro-trial')
    assert.equal(pool.getAccount(acc.id)?.planTierSource, 'acp')

    // Subsequent background poll skips re-probe.
    ageSnapshot(pool, acc.id)
    await refreshAccountQuotaPipeline(buildDeps('pro-trial'), pool.getAccount(acc.id)!, false)
    assert.equal(probes, 1)

    // If ACP confirms it really is paid 'pro', verifiedInProcess prevents re-probing on the next poll.
    const accPaid = pool.createAccountSlot('legacy-paid-hydrogen')
    pool.setAccountPlanTier(accPaid.id, 'pro', 'acp')
    pool.updateAccountQuotas(accPaid.id, { google: { remainingFraction: 1, weeklyFraction: 0.99 } }, 'paid@example.com')
    let paidProbes = 0
    const buildPaidDeps = (): QuotaRefreshDeps => ({
      ...buildDeps('pro'),
      readCliPlanTier: async () => {
        paidProbes += 1
        reverify.markVerified(accPaid.id)
        return 'pro'
      },
    })
    ageSnapshot(pool, accPaid.id)
    await refreshAccountQuotaPipeline(buildPaidDeps(), pool.getAccount(accPaid.id)!, false)
    assert.equal(paidProbes, 1)
    assert.equal(pool.getAccount(accPaid.id)?.planTier, 'pro')
    ageSnapshot(pool, accPaid.id)
    await refreshAccountQuotaPipeline(buildPaidDeps(), pool.getAccount(accPaid.id)!, false)
    assert.equal(paidProbes, 1, 'verifiedInProcess prevents repeating legacy Pro Trial re-check')

    // Explicit downgrade-handled state: an ACP pro-trial account seeing weekly-only CLI /usage
    // probes once on first observation, does NOT churn ACP on repeat polls (even with a sibling
    // 5h row), and re-arms immediately after a paid `/usage` poll so a later real downgrade probes.
    const accWeeklyTrial = pool.createAccountSlot('weekly-trial')
    pool.setAccountPlanTier(accWeeklyTrial.id, 'pro-trial', 'acp')
    pool.updateAccountQuotas(
      accWeeklyTrial.id,
      {
        google: { weeklyFraction: 0.95 },
        anthropic: { remainingFraction: 0.8, resetTime: new Date(Date.now() + 2 * 3_600_000).toISOString(), weeklyFraction: 0.9 },
      },
      'wtrial@example.com',
    )
    let weeklyTrialProbes = 0
    let weeklyMode = true
    const buildWeeklyTrialDeps = (): QuotaRefreshDeps => ({
      ...buildDeps('pro-trial'),
      readCliUsageFamilies: async () => ({
        google: {
          ...(weeklyMode ? {} : { remainingFraction: 0.9, resetTime: new Date(Date.now() + 3 * 3_600_000).toISOString() }),
          weeklyFraction: 0.95,
          weeklyResetTime: new Date(Date.now() + 5 * 86_400_000).toISOString(),
          description: 'Models within this group: Gemini 4 Hydrogen',
          updatedAt: Date.now(),
        },
      }),
      lastCliUsageGroups: () => [
        {
          name: 'Gemini Models',
          description: 'Models within this group: Gemini 4 Hydrogen',
          buckets: [
            ...(weeklyMode ? [] : [{ id: 'gemini-5h', window: '5h', remainingFraction: 0.9, resetTime: new Date(Date.now() + 3 * 3_600_000).toISOString() }]),
            { id: 'gemini-weekly', window: 'weekly', remainingFraction: 0.95 },
          ],
        },
      ],
      planTierDowngradeHandled: (a) => reverify.isDowngradeHandled(a.id),
      setPlanTierDowngradeHandled: (a, handled) => reverify.setDowngradeHandled(a.id, handled),
      readCliPlanTier: async () => {
        weeklyTrialProbes += 1
        reverify.markVerified(accWeeklyTrial.id)
        return 'pro-trial'
      },
    })
    ageSnapshot(pool, accWeeklyTrial.id)
    await refreshAccountQuotaPipeline(buildWeeklyTrialDeps(), pool.getAccount(accWeeklyTrial.id)!, false)
    assert.equal(weeklyTrialProbes, 1)
    assert.equal(reverify.isDowngradeHandled(accWeeklyTrial.id), true)
    ageSnapshot(pool, accWeeklyTrial.id)
    await refreshAccountQuotaPipeline(buildWeeklyTrialDeps(), pool.getAccount(accWeeklyTrial.id)!, false)
    assert.equal(weeklyTrialProbes, 1, 'handled weekly-only pro-trial must not churn ACP every poll')

    // Returning to paid `/usage` re-arms the downgrade edge so a later drop probes once again.
    weeklyMode = false
    ageSnapshot(pool, accWeeklyTrial.id)
    await refreshAccountQuotaPipeline(buildWeeklyTrialDeps(), pool.getAccount(accWeeklyTrial.id)!, false)
    assert.equal(reverify.isDowngradeHandled(accWeeklyTrial.id), false)
    weeklyMode = true
    ageSnapshot(pool, accWeeklyTrial.id)
    await refreshAccountQuotaPipeline(buildWeeklyTrialDeps(), pool.getAccount(accWeeklyTrial.id)!, false)
    assert.equal(weeklyTrialProbes, 2, 'fresh paid -> weekly-only edge triggers one new ACP probe')
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
  }
})
