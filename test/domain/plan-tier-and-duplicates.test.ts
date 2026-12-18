// Regressions for two reported panel bugs:
//  1. a paid account was badged Free (Flash-only Gemini group + a 5-hour window)
//     while its twin was badged Ultra — the account is actually Pro;
//  2. the same Google account sitting in the pool twice (primary + isolated
//     copy) was counted as two accounts' worth of quota.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  collectPlanTierEvidence,
  inferAccountPlanTier,
  isStalePlanTier,
  parseAcpPlanTier,
  resolveAccountPlanTier,
  resolvePlanTierMutation,
} from '../../src/common/plan-tier.ts'
import { PoolAdmin } from '../../src/domain/accounts/admin.ts'
import { PoolStore } from '../../src/domain/accounts/store.ts'
import {
  duplicateAccountIds,
  findDuplicateEmailGroups,
  siblingAliases,
} from '../../src/common/account-duplicates.ts'
import type { FamilyQuotaInfo, ManagedAccount, ModelFamily } from '../../src/common/pool-types.ts'

const flashPaid = {
  google: {
    remainingFraction: 0.9845,
    weeklyFraction: 0.9927,
    description: 'Models within this group: Gemini 3.8 Flash',
  },
} as never

const weeklyOnly = {
  google: { weeklyFraction: 0.99, description: 'Models within this group: Gemini 3.8 Flash' },
} as never

const sharedArgon = {
  google: {
    remainingFraction: 0.5,
    weeklyFraction: 0.5,
    description: 'Models within this group: Gemini 4 Neon, Gemini 4 Hydrogen, Gemini 4 Argon',
  },
} as never

const dedicatedArgon = {
  google: { remainingFraction: 1, weeklyFraction: 0.46, description: 'Models within this group: Gemini 4 Neon' },
  argon: { description: 'For paid Pro plans, Argon quota is separate.' },
} as never

function acc(over: Partial<ManagedAccount>): ManagedAccount {
  return { id: 'a', alias: 'a', dir: '/tmp/a', enabled: true, createdAt: 1, cooldowns: {}, ...over } as ManagedAccount
}

test('a Flash-only group with a 5-hour window is a paid Pro plan, never Free', () => {
  // The exact shape of the reported account: 98% 5h + 99% weekly, description
  // mentions only "Gemini 3.8 Flash". Free accounts have NO 5-hour window.
  assert.equal(inferAccountPlanTier({ quotas: flashPaid }), 'pro')
  assert.equal(resolveAccountPlanTier(acc({ quotas: flashPaid, planTier: 'free' })), 'pro')
})

test('weekly-only (no 5h window) stays Free', () => {
  assert.equal(inferAccountPlanTier({ quotas: weeklyOnly }), 'free')
  assert.equal(resolveAccountPlanTier(acc({ quotas: weeklyOnly, planTier: 'free' })), 'free')
})

test('a dedicated Argon bucket is Pro; a member list naming Argon proves nothing', () => {
  // 2026-11-24: agy 1.5.15 enumerates "… Gemini 4 Argon …" in the shared Gemini
  // group's description for EVERY paid plan and no longer emits a separate Argon
  // group, so the description shape below is all a Pro account looks like too.
  // Six Pro accounts were badged Ultra purely because of this string.
  assert.equal(inferAccountPlanTier({ quotas: sharedArgon }), 'pro')
  assert.equal(inferAccountPlanTier({ quotas: dedicatedArgon }), 'pro')
  assert.equal(inferAccountPlanTier({ quotas: dedicatedArgon, dedicatedGroups: ['argon'] }), 'pro')
})

test('a stale Ultra badge with no Argon evidence at all is corrected to Pro', () => {
  // Reported primary: stored 'ultra', but the group description and models carry
  // no Argon whatsoever -> the stored tier is stale.
  assert.equal(resolveAccountPlanTier(acc({ quotas: flashPaid, planTier: 'ultra' })), 'pro')
})

test('a stored Ultra is always re-derived: no quota signal can prove the fold', () => {
  // The licence service holds the real tier; until the plugin reads it, an Ultra
  // badge would be a guess — and the guess that misfired on six accounts is
  // exactly the one this rule refuses to make.
  const evidence = collectPlanTierEvidence({ quotas: sharedArgon })
  assert.equal(isStalePlanTier('ultra', evidence), true)
  assert.equal(resolveAccountPlanTier(acc({ quotas: sharedArgon, planTier: 'ultra' })), 'pro')
})

test('a Pro/Enterprise badge is never auto-downgraded by weaker evidence', () => {
  assert.equal(resolveAccountPlanTier(acc({ quotas: flashPaid, planTier: 'pro' })), 'pro')
  assert.equal(resolveAccountPlanTier(acc({ quotas: flashPaid, planTier: 'enterprise' })), 'enterprise')
  assert.equal(isStalePlanTier('pro', collectPlanTierEvidence({ quotas: weeklyOnly })), false)
})

test('quotaUnavailable no_summary_access with no 5h window is Free', () => {
  assert.equal(
    inferAccountPlanTier({
      quotas: { google: { weeklyFraction: 1 } } as never,
      quotaUnavailable: { reason: 'no_summary_access', since: 0, retryAfter: 0 } as never,
    }),
    'free',
  )
})

test('the same Google account twice is reported once, case-insensitively', () => {
  const accounts = [
    acc({ id: 'p', alias: '主账号', email: 'G986465568@gmail.com' }),
    acc({ id: 'd', alias: 'g98', email: 'g986465568@gmail.com' }),
    acc({ id: 'x', alias: 'dao', email: 'other@gmail.com' }),
    acc({ id: 'n', alias: 'noemail' }),
  ]
  const groups = findDuplicateEmailGroups(accounts)
  assert.equal(groups.length, 1)
  assert.equal(groups[0]!.email, 'g986465568@gmail.com')
  assert.deepEqual(groups[0]!.ids.sort(), ['d', 'p'])
  assert.deepEqual([...duplicateAccountIds(accounts)].sort(), ['d', 'p'])
  assert.deepEqual(siblingAliases(accounts[0]!, accounts), ['g98'])
  assert.deepEqual(siblingAliases(accounts[2]!, accounts), [])
  assert.deepEqual(siblingAliases(accounts[3]!, accounts), [], 'an empty email is never a duplicate')
})

test('a unique pool reports no duplicates and no siblings', () => {
  const accounts = [
    acc({ id: 'a', alias: 'a', email: 'a@x.com' }),
    acc({ id: 'b', alias: 'b', email: 'b@x.com' }),
  ]
  assert.deepEqual(findDuplicateEmailGroups(accounts), [])
  assert.equal(duplicateAccountIds(accounts).size, 0)
})

test('a free account reporting the unmetered 100% 5h placeholder is NOT Pro', () => {
  // Live 2026-11-23: a Free account (no Argon, 13 models) was badged "Pro" because
  // it reported a 5h bucket at 100% whose reset was always ~5h away — the
  // unmetered placeholder, not a paid window.
  const now = Date.now()
  const freeWithPlaceholder = {
    google: {
      remainingFraction: 1,
      resetTime: new Date(now + 4.8 * 3_600_000).toISOString(),
      weeklyFraction: 0.63,
      weeklyResetTime: new Date(now + 6 * 86_400_000).toISOString(),
    },
  } as never
  assert.equal(inferAccountPlanTier({ quotas: freeWithPlaceholder, now }), 'free')
  assert.equal(resolveAccountPlanTier(acc({ quotas: freeWithPlaceholder, planTier: 'free' })), 'free')
})

test('a 5h window that was actually used still proves a paid plan', () => {
  const now = Date.now()
  const paid = {
    google: {
      remainingFraction: 0.62,
      resetTime: new Date(now + 3 * 3_600_000).toISOString(),
      weeklyFraction: 0.9,
      weeklyResetTime: new Date(now + 5 * 86_400_000).toISOString(),
    },
  } as never
  assert.equal(inferAccountPlanTier({ quotas: paid, now }), 'pro')
})

test('parseAcpPlanTier classifies _meta.antigravity.tier payloads and ignores upgradeUri', () => {
  assert.equal(
    parseAcpPlanTier({
      sessionId: 's1',
      _meta: { antigravity: { tier: { name: 'Google AI Ultra', id: 'g1-ultra-tier', upgradeUri: '' } } },
    }),
    'ultra',
  )
  assert.equal(
    parseAcpPlanTier({
      _meta: {
        antigravity: {
          tier: { name: 'Google AI Pro', id: 'g1-pro-tier', upgradeUri: 'https://antigravity.google/g1-upgrade-ultra' },
        },
      },
    }),
    'pro',
  )
  assert.equal(parseAcpPlanTier({ meta: { antigravity: { tier: { id: 'g1-ultra-lite-tier' } } } }), 'ultra')
  assert.equal(parseAcpPlanTier({ id: 'g1-plus-tier' }), 'plus')
  assert.equal(parseAcpPlanTier({ id: 'g1-plus-tier', name: 'Antigravity Starter Quota' }), 'plus')
  assert.equal(parseAcpPlanTier({ id: 'g1-pro-tier', name: 'Google AI Pro · Trial' }), 'pro-trial')
  assert.equal(parseAcpPlanTier({ id: 'g1-pro-trial-tier' }), 'pro-trial')
  assert.equal(parseAcpPlanTier({ id: 'free-tier', name: 'Antigravity Starter Quota' }), 'free')
  assert.equal(parseAcpPlanTier({ id: 'free-tier' }), 'free')
  assert.equal(parseAcpPlanTier({ id: 'legacy-tier', name: 'Legacy' }), 'free')
  assert.equal(parseAcpPlanTier({ id: 'gcp-enterprise-tier' }), 'enterprise')
  assert.equal(parseAcpPlanTier({ id: 'gcp-ge-ultra-tier' }), 'enterprise')
  assert.equal(parseAcpPlanTier({ id: 'agy_business_paygo_tier' }), 'enterprise')
  assert.equal(parseAcpPlanTier(null), undefined)
  assert.equal(parseAcpPlanTier('ultra'), undefined)
  assert.equal(parseAcpPlanTier({}), undefined)
  assert.equal(parseAcpPlanTier({ _meta: { antigravity: { tier: { upgradeUri: 'https://ultra.example' } } } }), undefined)
})

test('ACP-verified Ultra survives resolveAccountPlanTier while legacy unverified Ultra heals to Pro', () => {
  assert.equal(isStalePlanTier('ultra', collectPlanTierEvidence({ quotas: sharedArgon })), true)
  assert.equal(
    isStalePlanTier('ultra', collectPlanTierEvidence({ quotas: sharedArgon }), undefined, 'inferred'),
    true,
  )
  assert.equal(
    isStalePlanTier('ultra', collectPlanTierEvidence({ quotas: sharedArgon }), undefined, 'acp'),
    false,
  )
  assert.equal(
    resolveAccountPlanTier(acc({ quotas: sharedArgon, planTier: 'ultra', planTierSource: 'acp' })),
    'ultra',
  )
  assert.equal(
    resolveAccountPlanTier(acc({ quotas: sharedArgon, planTier: 'ultra' })),
    'pro',
  )
  assert.equal(
    resolveAccountPlanTier(
      acc({
        quotas: weeklyOnly,
        planTier: 'ultra',
        planTierSource: 'acp',
        quotaUnavailable: { reason: 'no_summary_access', since: 1, retryAfter: 2 },
      }),
    ),
    'free',
  )
  assert.equal(
    resolveAccountPlanTier(
      acc({ quotas: sharedArgon, planTier: 'ultra', planTierSource: 'acp', planTierOverride: 'pro' }),
    ),
    'pro',
  )
})

test('resolvePlanTierMutation, PoolAdmin, resetAccountIdentity, and PoolStore protect ACP tier across processes', () => {
  assert.deepEqual(
    resolvePlanTierMutation({ planTier: 'pro' }, 'ultra', 'acp'),
    { changed: true, planTier: 'ultra', planTierSource: 'acp' },
  )
  assert.deepEqual(
    resolvePlanTierMutation({ planTier: 'ultra', planTierSource: 'acp' }, 'pro', 'inferred'),
    { changed: false, planTier: 'ultra', planTierSource: 'acp' },
  )
  assert.deepEqual(
    resolvePlanTierMutation({ planTier: 'ultra', planTierSource: 'acp' }, 'free', 'inferred'),
    { changed: false, planTier: 'ultra', planTierSource: 'acp' },
  )
  assert.deepEqual(
    resolvePlanTierMutation({ planTier: 'pro', planTierSource: 'acp' }, 'free', 'inferred'),
    { changed: false, planTier: 'pro', planTierSource: 'acp' },
  )
  assert.deepEqual(
    resolvePlanTierMutation({ planTier: 'ultra', planTierSource: 'acp' }, 'free', 'inferred', { allowDowngrade: true }),
    { changed: true, planTier: 'free', planTierSource: undefined },
  )
  assert.deepEqual(
    resolvePlanTierMutation(
      { planTier: 'pro', planTierSource: 'acp', quotaUnavailable: { reason: 'no_summary_access', since: 1, retryAfter: 2 } },
      'free',
      'inferred',
    ),
    { changed: true, planTier: 'free', planTierSource: undefined },
  )
  assert.deepEqual(
    resolvePlanTierMutation({ planTier: 'ultra', planTierSource: 'acp' }, 'free', 'acp'),
    { changed: true, planTier: 'free', planTierSource: 'acp' },
  )

  const dir = mkdtempSync(join(tmpdir(), 'agy-plan-tier-store-'))
  try {
    const storeA = new PoolStore(dir)
    const storeB = new PoolStore(dir)
    const initial = {
      version: 1 as const,
      mode: 'sequential' as const,
      defaultCooldownMs: 600_000,
      maxCooldownMs: 3_600_000,
      accounts: [acc({ id: 'q98', alias: 'q98', planTier: 'pro' })],
    }
    storeA.persist(initial)

    const loadedA = storeA.load().data
    const loadedB = storeB.load().data
    storeA.markKnown('q98')
    storeB.markKnown('q98')
    storeA.snapshot(loadedA)
    storeB.snapshot(loadedB)

    const adminB = new PoolAdmin({
      baseDir: dir,
      authStrikes: new Map(),
      getData: () => loadedB,
      persist: () => storeB.persist(loadedB),
      markKnown: (id) => storeB.markKnown(id),
      ensureIsolatedKeychain: () => {},
      pool: { hasDedicatedGroup: () => false },
      selectAccount: () => null,
    })

    // Process B learns Ultra from ACP; Process A still holds stale 'pro' snapshot and saves unrelated cooldown.
    assert.equal(adminB.setAccountPlanTier('q98', 'ultra', 'acp'), true)
    loadedA.accounts[0]!.cooldowns.anthropic = { cooldownUntil: Date.now() + 60_000, reason: '429', consecutiveFailures: 1 }
    const mergedA = storeA.persist(loadedA)
    assert.equal(mergedA.accounts[0]!.planTier, 'ultra')
    assert.equal(mergedA.accounts[0]!.planTierSource, 'acp')

    // Inferred 'pro' on Process B must not downgrade ACP 'ultra'; explicit ACP 'pro' or free downgrade does; identity reset clears both.
    assert.equal(adminB.setAccountPlanTier('q98', 'pro', 'inferred'), true)
    assert.equal(loadedB.accounts[0]!.planTier, 'ultra')
    assert.equal(loadedB.accounts[0]!.planTierSource, 'acp')

    assert.equal(adminB.setAccountPlanTier('q98', 'pro', 'acp'), true)
    assert.equal(loadedB.accounts[0]!.planTier, 'pro')
    assert.equal(loadedB.accounts[0]!.planTierSource, 'acp')

    // Plain inferred 'free' cannot clobber ACP-verified 'pro'; allowDowngrade / ACP 'free' can.
    assert.equal(adminB.setAccountPlanTier('q98', 'free', 'inferred'), true)
    assert.equal(loadedB.accounts[0]!.planTier, 'pro')
    assert.equal(loadedB.accounts[0]!.planTierSource, 'acp')

    assert.equal(adminB.setAccountPlanTier('q98', 'free', 'inferred', { allowDowngrade: true }), true)
    assert.equal(loadedB.accounts[0]!.planTier, 'free')
    assert.equal(loadedB.accounts[0]!.planTierSource, undefined)

    adminB.setAccountPlanTier('q98', 'pro', 'acp')
    assert.equal(adminB.setAccountPlanTier('q98', 'free', 'acp'), true)
    assert.equal(loadedB.accounts[0]!.planTier, 'free')
    assert.equal(loadedB.accounts[0]!.planTierSource, 'acp')

    adminB.setAccountPlanTier('q98', 'ultra', 'acp')
    adminB.resetAccountIdentity('q98', 'other@gmail.com')
    assert.equal(loadedB.accounts[0]!.planTier, undefined)
    assert.equal(loadedB.accounts[0]!.planTierSource, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('authoritative groups[] with idle 100% 5h bucket infers Pro while weekly-only + epoch-0 stays Free', () => {
  const now = Date.now()
  const reset5h = new Date(now + 5 * 3_600_000).toISOString()
  const idlePaidGroups = [
    {
      name: 'Gemini Models',
      description: 'Models within this group: Gemini 4 Neon, Gemini 4 Hydrogen',
      buckets: [
        { id: 'gemini-5h', window: '5h', remainingFraction: 1, resetTime: reset5h },
        { id: 'gemini-weekly', window: 'weekly', remainingFraction: 0.999, resetTime: new Date(now + 6 * 86_400_000).toISOString() },
      ],
    },
  ]
  const idlePaidQuotas = {
    google: {
      remainingFraction: 1,
      resetTime: reset5h,
      weeklyFraction: 0.999,
      weeklyResetTime: new Date(now + 6 * 86_400_000).toISOString(),
      updatedAt: now,
    },
  } as never
  assert.equal(inferAccountPlanTier({ groups: idlePaidGroups, quotas: idlePaidQuotas, now }), 'pro')

  const freeGroupsWithEpochZero = [
    {
      name: 'Gemini Models',
      description: 'Models within this group: Gemini 3.8 Flash',
      buckets: [
        { id: 'gemini-5h', window: '5h', remainingFraction: 1, resetTime: '1970-01-01T00:00:00Z' },
        { id: 'gemini-weekly', window: 'weekly', remainingFraction: 0.95, resetTime: new Date(now + 6 * 86_400_000).toISOString() },
      ],
    },
  ]
  assert.equal(inferAccountPlanTier({ groups: freeGroupsWithEpochZero, now }), 'free')
})

test('updatedAt-anchored placeholder check stays stable across wall-clock drift and non-ACP pro resists bare free', () => {
  const updatedAt = Date.UTC(2026, 11, 6, 18, 0, 0)
  const snapshotQuotas = {
    google: {
      remainingFraction: 1,
      resetTime: new Date(updatedAt + 4.9 * 3_600_000).toISOString(),
      weeklyFraction: 0.9,
      weeklyResetTime: new Date(updatedAt + 6 * 86_400_000).toISOString(),
      updatedAt,
    },
  } as never
  const atOneMin = inferAccountPlanTier({ quotas: snapshotQuotas, now: updatedAt + 60_000 })
  const atFortyFiveMin = inferAccountPlanTier({ quotas: snapshotQuotas, now: updatedAt + 45 * 60_000 })
  assert.equal(atOneMin, 'free')
  assert.equal(atFortyFiveMin, atOneMin, 'wall-clock drift must not flip a static snapshot between Free and Pro')

  assert.deepEqual(
    resolvePlanTierMutation({ planTier: 'pro' }, 'free', 'inferred'),
    { changed: false, planTier: 'pro', planTierSource: undefined },
  )
  assert.deepEqual(
    resolvePlanTierMutation({ planTier: 'enterprise' }, 'free', 'inferred'),
    { changed: false, planTier: 'enterprise', planTierSource: undefined },
  )
  assert.deepEqual(
    resolvePlanTierMutation({ planTier: 'pro' }, 'free', 'inferred', { allowDowngrade: true }),
    { changed: true, planTier: 'free', planTierSource: undefined },
  )
})

test('collectPlanTierEvidence freshness: fresh google suppresses stale anthropic, but fresh anthropic 5h overrides stale google weekly', () => {
  // Direction 1 (Pro -> Free downgrade): fresh weekly-only google suppresses older leftover anthropic row.
  const downgradedQuotas: Partial<Record<ModelFamily, FamilyQuotaInfo>> = {
    google: {
      weeklyFraction: 0.99,
      weeklyResetTime: '2026-12-12T23:34:58Z',
      description: 'Models within this group: Gemini 4 Hydrogen',
      updatedAt: 2_000_000,
    },
    anthropic: {
      remainingFraction: 1,
      weeklyFraction: 0,
      weeklyResetTime: '2026-12-01T18:41:42Z',
      description: 'Models within this group: Claude Sonnet 4.6, Claude Opus 4.6, GPT-OSS 120B',
      updatedAt: 1_000_000,
    },
  }
  assert.equal(collectPlanTierEvidence({ quotas: downgradedQuotas }).has5h, false)
  assert.equal(inferAccountPlanTier({ quotas: downgradedQuotas }), 'free')
  assert.equal(resolveAccountPlanTier(acc({ quotas: downgradedQuotas, planTier: 'free' })), 'free')
  assert.equal(resolveAccountPlanTier(acc({ quotas: downgradedQuotas, planTier: 'plus', planTierSource: 'acp' })), 'plus')

  // Same-timestamp snapshot: an undated 100% dummy 3p-5h (Plus REST summary) stays non-5h,
  // while a genuine active/dated sibling 5h row from the same snapshot still counts as 5h.
  const equalAgeDummyQuotas: Partial<Record<ModelFamily, FamilyQuotaInfo>> = {
    google: { weeklyFraction: 0.99, updatedAt: 2_000_000 },
    anthropic: { remainingFraction: 1, weeklyFraction: 1, updatedAt: 2_000_000 },
  }
  assert.equal(collectPlanTierEvidence({ quotas: equalAgeDummyQuotas }).has5h, false)

  const equalAgeLiveSiblingQuotas: Partial<Record<ModelFamily, FamilyQuotaInfo>> = {
    google: { weeklyFraction: 0.99, updatedAt: 2_000_000 },
    anthropic: { remainingFraction: 0.85, resetTime: '2026-12-08T05:00:00Z', weeklyFraction: 0.92, updatedAt: 2_000_000 },
  }
  assert.equal(collectPlanTierEvidence({ quotas: equalAgeLiveSiblingQuotas }).has5h, true)
  assert.equal(inferAccountPlanTier({ quotas: equalAgeLiveSiblingQuotas }), 'pro')

  // Legacy data where both google and sibling omit updatedAt (0 === 0):
  // live consumed/dated sibling 5h still counts, while undated 100% dummy stays non-5h.
  const legacyNoTimestampLive: Partial<Record<ModelFamily, FamilyQuotaInfo>> = {
    google: { weeklyFraction: 0.95 },
    anthropic: { remainingFraction: 0.8, resetTime: '2026-12-08T05:00:00Z', weeklyFraction: 0.9 },
  }
  assert.equal(collectPlanTierEvidence({ quotas: legacyNoTimestampLive }).has5h, true)
  assert.equal(inferAccountPlanTier({ quotas: legacyNoTimestampLive }), 'pro')

  const legacyNoTimestampDummy: Partial<Record<ModelFamily, FamilyQuotaInfo>> = {
    google: { weeklyFraction: 0.95 },
    anthropic: { remainingFraction: 1, weeklyFraction: 0 },
  }
  assert.equal(collectPlanTierEvidence({ quotas: legacyNoTimestampDummy }).has5h, false)
  assert.equal(inferAccountPlanTier({ quotas: legacyNoTimestampDummy }), 'free')

  // Direction 2 (Free -> Paid upgrade): stale weekly-only google + strictly newer anthropic 5h row must infer Pro.
  const upgradedQuotas: Partial<Record<ModelFamily, FamilyQuotaInfo>> = {
    google: {
      weeklyFraction: 0.95,
      weeklyResetTime: '2026-12-12T23:34:58Z',
      description: 'Models within this group: Gemini 4 Hydrogen',
      updatedAt: 1_000_000,
    },
    anthropic: {
      remainingFraction: 0.85,
      resetTime: '2026-12-08T05:00:00Z',
      weeklyFraction: 0.92,
      weeklyResetTime: '2026-12-12T23:34:58Z',
      description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
      updatedAt: 2_000_000,
    },
  }
  assert.equal(collectPlanTierEvidence({ quotas: upgradedQuotas }).has5h, true)
  assert.equal(inferAccountPlanTier({ quotas: upgradedQuotas }), 'pro')
  assert.equal(resolveAccountPlanTier(acc({ quotas: upgradedQuotas, planTier: 'free' })), 'pro')
  assert.equal(resolveAccountPlanTier(acc({ quotas: upgradedQuotas, planTier: 'plus', planTierSource: 'acp' })), 'pro')

  // Plus shares weekly-only /usage with Free: inferred 'free' must not demote ACP 'plus' unless no_summary_access.
  assert.deepEqual(
    resolvePlanTierMutation({ planTier: 'plus', planTierSource: 'acp' }, 'free', 'inferred', { allowDowngrade: true }),
    { changed: false, planTier: 'plus', planTierSource: 'acp' },
  )
  assert.deepEqual(
    resolvePlanTierMutation(
      { planTier: 'plus', planTierSource: 'acp', quotaUnavailable: { reason: 'no_summary_access', since: 1, retryAfter: 2 } },
      'free',
      'inferred',
    ),
    { changed: true, planTier: 'free', planTierSource: undefined },
  )
  assert.deepEqual(
    resolvePlanTierMutation({ planTier: 'plus', planTierSource: 'acp' }, 'pro', 'inferred'),
    { changed: true, planTier: 'pro', planTierSource: undefined },
  )
  assert.deepEqual(
    resolvePlanTierMutation({ planTier: 'plus', planTierSource: 'acp' }, 'free', 'acp'),
    { changed: true, planTier: 'free', planTierSource: 'acp' },
  )

  // ACP 'pro-trial' resists conservative inferred 'pro', but allows ACP updates and explicit downgrades.
  assert.deepEqual(
    resolvePlanTierMutation({ planTier: 'pro-trial', planTierSource: 'acp' }, 'pro', 'inferred'),
    { changed: false, planTier: 'pro-trial', planTierSource: 'acp' },
  )
  assert.deepEqual(
    resolvePlanTierMutation({ planTier: 'pro-trial', planTierSource: 'acp' }, 'pro', 'acp'),
    { changed: true, planTier: 'pro', planTierSource: 'acp' },
  )
  assert.equal(
    isStalePlanTier('pro-trial', collectPlanTierEvidence({ quotas: weeklyOnly }), { reason: 'no_summary_access', since: 1, retryAfter: 2 }, 'acp'),
    true,
  )
  assert.equal(isStalePlanTier('plus', collectPlanTierEvidence({ quotas: flashPaid }), undefined, 'acp'), true)
  assert.equal(isStalePlanTier('plus', collectPlanTierEvidence({ quotas: weeklyOnly }), undefined, 'acp'), false)
  // Read-only resolver agrees with mutation path: ACP 'plus' + no_summary_access resolves to 'free'.
  assert.equal(
    isStalePlanTier('plus', collectPlanTierEvidence({ quotas: weeklyOnly }), { reason: 'no_summary_access', since: 1, retryAfter: 2 }, 'acp'),
    true,
  )
  assert.equal(
    resolveAccountPlanTier(
      acc({
        quotas: weeklyOnly,
        planTier: 'plus',
        planTierSource: 'acp',
        quotaUnavailable: { reason: 'no_summary_access', since: 1, retryAfter: 2 },
      }),
    ),
    'free',
  )
})

test('collectPlanTierEvidence preserves live dedicated argon bucket even when google description omits argon', () => {
  const liveSplit: Partial<Record<ModelFamily, FamilyQuotaInfo>> = {
    google: {
      weeklyFraction: 0.9,
      description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen',
      updatedAt: 2_000_000,
    },
    argon: {
      weeklyFraction: 0.8,
      updatedAt: 2_000_000,
    },
  }
  assert.equal(collectPlanTierEvidence({ quotas: liveSplit }).argonDedicated, true)
  assert.equal(inferAccountPlanTier({ quotas: liveSplit }), 'pro')

  const staleAfterDowngrade: Partial<Record<ModelFamily, FamilyQuotaInfo>> = {
    google: {
      weeklyFraction: 0.99,
      description: 'Models within this group: Gemini 4 Hydrogen',
      updatedAt: 2_000_000,
    },
    argon: {
      weeklyFraction: 0.8,
      updatedAt: 1_000_000,
    },
  }
  assert.equal(collectPlanTierEvidence({ quotas: staleAfterDowngrade, dedicatedGroups: ['argon'] }).argonDedicated, false)
  assert.equal(inferAccountPlanTier({ quotas: staleAfterDowngrade, dedicatedGroups: ['argon'] }), 'free')
})
