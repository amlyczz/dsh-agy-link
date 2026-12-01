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
import { AccountPoolManager } from '../../../src/host/pool.ts'
import { refreshAccountQuotaPipeline, type QuotaRefreshDeps } from '../../../src/features/quota/refresh.ts'
import { ACP_TIER_REVERIFY_MS, createPlanTierReverify } from '../../../src/host/plan-tier-reverify.ts'

/** The pipeline serves a snapshot younger than 10s from cache; a later poll must get past it. */
function ageSnapshot(pool: AccountPoolManager, accId: string): void {
  const quotas = pool.getAccount(accId)?.quotas
  for (const family of Object.keys(quotas ?? {})) {
    const q = quotas?.[family as keyof typeof quotas]
    if (q) q.updatedAt = Date.now() - 60_000
  }
}

function makeDeps(pool: AccountPoolManager, accId: string, acpResult: () => Promise<'ultra' | 'pro' | null>, reverify?: (id: string) => boolean): QuotaRefreshDeps {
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
})
