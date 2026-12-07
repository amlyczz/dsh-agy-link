import test from 'node:test'
import assert from 'node:assert/strict'
import { defaultPoolData, type AccountPoolData, type ManagedAccount } from '../../src/common/pool-types.ts'
import {
  extractKeyIdsFromUnified,
  extractOAuthIdsFromUnified,
  moveUnifiedCredential,
  resolveUnifiedCredentialOrder,
} from '../../src/common/credential-order.ts'
import { PoolAdmin } from '../../src/domain/accounts/admin.ts'
import {
  recordCreditsFailureInData,
  recordCreditsSuccessInData,
  resetActivePointersInData,
} from '../../src/domain/accounts/pool-extra-ops.ts'
import {
  collectBankedResetHints,
  isAccountCreditsEligible,
  resolveWaterfallRoute,
  type WaterfallConfigView,
} from '../../src/domain/accounts/waterfall.ts'
import type { StoredGeminiKeyPool } from '../../src/domain/keys/selection.ts'

function acc(id: string, over: Partial<ManagedAccount> = {}): ManagedAccount {
  return {
    id,
    alias: id,
    dir: '',
    enabled: true,
    createdAt: 1,
    cooldowns: {},
    quotas: {
      google: {
        remainingFraction: 0.8,
        weeklyFraction: 0.9,
        resetTime: new Date(Date.now() + 3_600_000).toISOString(),
        weeklyResetTime: new Date(Date.now() + 5 * 86_400_000).toISOString(),
        updatedAt: Date.now(),
      },
    },
    ...over,
  }
}

function keyPool(keys: StoredGeminiKeyPool['keys'], activeKeyId?: string): StoredGeminiKeyPool {
  return { version: 1, ...(activeKeyId ? { activeKeyId } : {}), keys }
}

function keyEntry(id: string, over: Partial<StoredGeminiKeyPool['keys'][number]> = {}) {
  return {
    id,
    alias: id,
    apiKey: `AIzaTestKey-${id}-123456`,
    enabled: true,
    createdAt: 1,
    ...over,
  }
}

function baseCfg(over: Partial<WaterfallConfigView> = {}): WaterfallConfigView {
  return {
    authMode: 'pool_fallback',
    useG1Credits: true,
    poolFallbackOrder: 'credits_then_key',
    poolSelectionPolicy: 'expiry_first',
    ...over,
  }
}

test('resolveWaterfallRoute strictly prefers L1 pool_free over L2 credits and L3 keys', () => {
  const a1 = acc('a1', { useG1Credits: true, aiCreditsBalance: 500 })
  const data: AccountPoolData = { ...defaultPoolData(), accounts: [a1] }
  const keys = keyPool([keyEntry('k1')])
  const decision = resolveWaterfallRoute({
    cfg: baseCfg(),
    poolData: data,
    keyPool: keys,
    family: 'google',
    model: 'gemini-4-hydrogen',
  })
  assert.equal(decision.kind, 'selected')
  if (decision.kind === 'selected') {
    assert.equal(decision.tier, 'pool_free')
    assert.equal(decision.fallback, false)
    assert.equal(decision.account.id, 'a1')
  }
})

test('L1 exhausted falls through L2 pool_credits (exempt from L1 cooldown/bench) then L3 key and auto-recovers to L1', () => {
  const now = 1_750_000_000_000
  const a1 = acc('a1', {
    cooldowns: { google: { cooldownUntil: now + 600_000, reason: 'quota', consecutiveFailures: 1 } },
    quotas: { google: { remainingFraction: 0.02, resetTime: new Date(now + 600_000).toISOString(), updatedAt: now } },
    useG1Credits: true,
    aiCreditsBalance: 200,
    bankedResets: [{ resetId: 'rc-1', displayLabel: 'Reset Pass', remainingCount: 2, claimable: true }],
  })
  const data: AccountPoolData = { ...defaultPoolData(), accounts: [a1] }
  const keys = keyPool([keyEntry('k1'), keyEntry('k2')])

  // Credits tier bypasses L1 cooldown + bench and surfaces banked reset hints.
  const l2 = resolveWaterfallRoute({
    cfg: baseCfg({ poolFallbackOrder: 'credits_then_key' }),
    poolData: data,
    keyPool: keys,
    family: 'google',
    model: 'gemini-4-hydrogen',
    now,
  })
  assert.equal(l2.kind, 'selected')
  assert.equal(l2.tier, 'pool_credits')
  if (l2.kind === 'selected' && l2.tier === 'pool_credits') {
    assert.equal(l2.account.id, 'a1')
    assert.equal(l2.fallback, true)
  }
  assert.deepEqual(l2.bankedResetHints, [{ accountId: 'a1', alias: 'a1', count: 2 }])

  // Depleting AI credits leaves L1 cooldown untouched & cascades to L3 key.
  recordCreditsFailureInData(data, undefined, 'a1', 'Your AI credits balance is too low', { depleted: true, now })
  assert.equal(a1.aiCreditsBalance, 0)
  assert.equal(isAccountCreditsEligible(a1, 'google', now, undefined, { useG1Credits: true }), false)

  const l3 = resolveWaterfallRoute({
    cfg: baseCfg({ poolFallbackOrder: 'credits_then_key' }),
    poolData: data,
    keyPool: keys,
    family: 'google',
    model: 'gemini-4-hydrogen',
    now,
  })
  assert.equal(l3.kind, 'selected')
  if (l3.kind === 'selected' && l3.tier === 'gemini_api_key') {
    assert.equal(l3.key.id, 'k1')
    assert.equal(l3.fallback, true)
  }

  // Once L1 resets and cooldown expires, L1 automatically recovers on the very next turn.
  a1.cooldowns = {}
  a1.quotas.google = { remainingFraction: 1, resetTime: new Date(now + 18_000_000).toISOString(), updatedAt: now + 700_000 }
  const recovered = resolveWaterfallRoute({
    cfg: baseCfg({ poolFallbackOrder: 'credits_then_key' }),
    poolData: data,
    keyPool: keys,
    family: 'google',
    model: 'gemini-4-hydrogen',
    now: now + 700_000,
  })
  assert.equal(recovered.kind, 'selected')
  if (recovered.kind === 'selected') {
    assert.equal(recovered.tier, 'pool_free')
    assert.equal(recovered.fallback, false)
  }
})

test('key_then_credits picks L3 for Gemini models and skips L3 cleanly without silent downgrade for non-Gemini models', () => {
  const now = 1_750_000_000_000
  const a1 = acc('a1', {
    cooldowns: {
      google: { cooldownUntil: now + 600_000, reason: 'quota', consecutiveFailures: 1 },
      anthropic: { cooldownUntil: now + 600_000, reason: 'quota', consecutiveFailures: 1 },
      openai: { cooldownUntil: now + 600_000, reason: 'quota', consecutiveFailures: 1 },
      argon: { cooldownUntil: now + 600_000, reason: 'quota', consecutiveFailures: 1 },
    },
    quotas: {
      google: { remainingFraction: 0.0, resetTime: new Date(now + 600_000).toISOString(), updatedAt: now },
      anthropic: { remainingFraction: 0.0, weeklyFraction: 0.0, resetTime: new Date(now + 600_000).toISOString(), updatedAt: now },
      openai: { remainingFraction: 0.0, resetTime: new Date(now + 600_000).toISOString(), updatedAt: now },
      argon: { weeklyFraction: 0.0, weeklyResetTime: new Date(now + 600_000).toISOString(), updatedAt: now },
    },
    useG1Credits: true,
    aiCreditsBalance: 100,
  })
  const data: AccountPoolData = { ...defaultPoolData(), accounts: [a1] }
  const keys = keyPool([keyEntry('k1')])

  const gem = resolveWaterfallRoute({
    cfg: baseCfg({ poolFallbackOrder: 'key_then_credits' }),
    poolData: data,
    keyPool: keys,
    family: 'google',
    model: 'gemini-4-hydrogen',
    now,
  })
  assert.equal(gem.kind, 'selected')
  assert.equal(gem.tier, 'gemini_api_key')

  for (const [family, model] of [
    ['anthropic', 'claude-opus-4-6-thinking'],
    ['google', 'gemini-pro-orchestrator-neon'],
    ['argon', 'gemini-4-argon-high'],
    ['openai', 'gpt-oss-120b'],
  ] as const) {
    const decision = resolveWaterfallRoute({
      cfg: baseCfg({ poolFallbackOrder: 'key_then_credits' }),
      poolData: data,
      keyPool: keys,
      family,
      model,
      now,
    })
    assert.equal(decision.kind, 'selected', `expected L2 credits for ${model}`)
    assert.equal(decision.tier, 'pool_credits', `${model} must never route onto Gemini key`)

    const keyOnly = resolveWaterfallRoute({
      cfg: baseCfg({ authMode: 'gemini_api_key' }),
      poolData: data,
      keyPool: keys,
      family,
      model,
      now,
    })
    assert.equal(keyOnly.kind, 'unavailable', `gemini_api_key mode must reject ${model} rather than downgrade`)
    if (keyOnly.kind === 'unavailable') {
      assert.equal(keyOnly.l3SkippedIncompatibleModel, true)
      assert.equal(keyOnly.resetCanUnblock, false)
    }
  }
})

test('poolSelectionPolicy honours expiry_first vs manual_order, policy switch pointer reset, and concurrent-pin guard', () => {
  const now = 1_750_000_000_000
  const laterReset = acc('acc_first_in_list', {
    quotas: {
      google: {
        remainingFraction: 0.9,
        resetTime: new Date(now + 4 * 3_600_000).toISOString(),
        weeklyResetTime: new Date(now + 6 * 86_400_000).toISOString(),
        updatedAt: now,
      },
    },
  })
  const soonReset = acc('acc_second_expiring', {
    quotas: {
      google: {
        remainingFraction: 0.9,
        resetTime: new Date(now + 1800_000).toISOString(),
        weeklyResetTime: new Date(now + 2 * 86_400_000).toISOString(),
        updatedAt: now,
      },
    },
  })
  const data: AccountPoolData = {
    ...defaultPoolData(),
    activeAccountIds: { google: 'acc_first_in_list' },
    lastActiveAccountId: 'acc_first_in_list',
    accounts: [laterReset, soonReset],
  }

  // Pinned stays sticky even under expiry_first until cleared or switched.
  const pinnedFirst = resolveWaterfallRoute({
    cfg: baseCfg({ authMode: 'google_pool', poolSelectionPolicy: 'expiry_first' }),
    poolData: data,
    family: 'google',
    model: 'gemini-4-hydrogen',
    now,
  })
  assert.equal(pinnedFirst.kind === 'selected' && pinnedFirst.tier !== 'gemini_api_key' && pinnedFirst.account.id, 'acc_first_in_list')

  // Switching policy clears stale pointers so expiry_first immediately picks soonReset.
  resetActivePointersInData(data)
  assert.deepEqual(data.activeAccountIds, {})
  assert.equal(data.lastActiveAccountId, undefined)

  const byExpiry = resolveWaterfallRoute({
    cfg: baseCfg({ authMode: 'google_pool', poolSelectionPolicy: 'expiry_first' }),
    poolData: data,
    family: 'google',
    model: 'gemini-4-hydrogen',
    now,
  })
  assert.equal(byExpiry.kind === 'selected' && byExpiry.tier !== 'gemini_api_key' && byExpiry.account.id, 'acc_second_expiring')

  // Clear pointer again -> manual_order strictly follows list order (acc_first_in_list).
  resetActivePointersInData(data)
  const byManual = resolveWaterfallRoute({
    cfg: baseCfg({ authMode: 'google_pool', poolSelectionPolicy: 'manual_order' }),
    poolData: data,
    family: 'google',
    model: 'gemini-4-hydrogen',
    now,
  })
  assert.equal(byManual.kind === 'selected' && byManual.tier !== 'gemini_api_key' && byManual.account.id, 'acc_first_in_list')

  // Concurrent manual-pin guard: advanceAccount must NOT clobber active pin moved elsewhere.
  const a3 = acc('acc_third')
  data.accounts.push(a3)
  data.activeAccountIds = { google: 'acc_third' }
  let persisted = 0
  const admin = new PoolAdmin({
    baseDir: '/tmp/unused',
    authStrikes: new Map(),
    getData: () => data,
    persist: () => { persisted += 1 },
    markKnown: () => undefined,
    ensureIsolatedKeychain: () => undefined,
    pool: { hasDedicatedGroup: () => false },
    selectAccount: () => a3,
    getPolicy: () => 'manual_order',
  })
  const adv = admin.advanceAccount('acc_first_in_list', 'google')
  assert.equal(adv, 'acc_third')
  assert.equal(data.activeAccountIds.google, 'acc_third')
  assert.equal(persisted, 0, 'concurrent manual pin already valid -> no overwrite needed')
})

test('critical auth (TOS_VIOLATION) blocks L2 credits and recordCreditsSuccess keeps L1 cooldown intact', () => {
  const now = 1_750_000_000_000
  const tosAcc = acc('tos', {
    authRequired: true,
    authError: 'TOS_VIOLATION',
    useG1Credits: true,
    aiCreditsBalance: 999,
  })
  assert.equal(isAccountCreditsEligible(tosAcc, 'google', now, undefined, { useG1Credits: true }), false)

  const okAcc = acc('ok', {
    cooldowns: { google: { cooldownUntil: now + 900_000, reason: 'quota', consecutiveFailures: 2 } },
    creditsCooldown: { cooldownUntil: now - 10, reason: 'transient', consecutiveFailures: 1 },
    useG1Credits: true,
  })
  const data: AccountPoolData = { ...defaultPoolData(), accounts: [okAcc] }
  recordCreditsSuccessInData(data, 'ok', now)
  assert.equal(okAcc.creditsCooldown, undefined)
  assert.ok(okAcc.cooldowns.google, 'L2 credit success must preserve L1 family cooldown')
  assert.deepEqual(collectBankedResetHints([tosAcc, okAcc]), [])
})

test('resolveUnifiedCredentialOrder normalizes, deduplicates, prunes stale tokens, appends new entries, and moves safely', () => {
  const refs = resolveUnifiedCredentialOrder(
    ['a1', 'a2', 'a3'],
    ['gemini_api_key', 'k2'],
    ['gemini_key:k2', 'stale_acc', 'a2', 'gemini_api_key', 'a2', 'gemini_key:k2', 'k2', 'gemini_key:deleted'],
  )
  assert.deepEqual(refs, [
    { kind: 'gemini_key', id: 'k2', token: 'gemini_key:k2' },
    { kind: 'oauth', id: 'a2', token: 'a2' },
    { kind: 'gemini_key', id: 'gemini_api_key', token: 'gemini_api_key' },
    { kind: 'oauth', id: 'a1', token: 'a1' },
    { kind: 'oauth', id: 'a3', token: 'a3' },
  ])
  const tokens = refs.map((r) => r.token)
  assert.deepEqual(extractOAuthIdsFromUnified(tokens, new Set(['a1', 'a2', 'a3'])), ['a2', 'a1', 'a3'])
  assert.deepEqual(extractKeyIdsFromUnified(tokens, new Set(['gemini_api_key', 'k2'])), ['k2', 'gemini_api_key'])
  assert.equal(moveUnifiedCredential(tokens, 'gemini_key:k2', -1), null)
  assert.equal(moveUnifiedCredential(tokens, 'a3', 1), null)
  assert.deepEqual(moveUnifiedCredential(tokens, 'a2', -1), ['a2', 'gemini_key:k2', 'gemini_api_key', 'a1', 'a3'])
})

test('pool_fallback + manual_order walks interleaved OAuth + Gemini Key credentialOrder, respects pins, skips non-Gemini, and recovers', () => {
  const now = 1_750_000_000_000
  const allQuotas = {
    google: { remainingFraction: 0.8, weeklyFraction: 0.9, resetTime: new Date(now + 3_600_000).toISOString(), weeklyResetTime: new Date(now + 5 * 86_400_000).toISOString(), updatedAt: now },
    anthropic: { remainingFraction: 0.8, weeklyFraction: 0.9, resetTime: new Date(now + 3_600_000).toISOString(), weeklyResetTime: new Date(now + 5 * 86_400_000).toISOString(), updatedAt: now },
    openai: { remainingFraction: 0.8, weeklyFraction: 0.9, resetTime: new Date(now + 3_600_000).toISOString(), weeklyResetTime: new Date(now + 5 * 86_400_000).toISOString(), updatedAt: now },
    argon: { weeklyFraction: 0.9, weeklyResetTime: new Date(now + 5 * 86_400_000).toISOString(), updatedAt: now },
  }
  const a1 = acc('a1', { quotas: allQuotas, useG1Credits: true, aiCreditsBalance: 100 })
  const a2 = acc('a2', { quotas: allQuotas, useG1Credits: true, aiCreditsBalance: 100 })
  const data: AccountPoolData = { ...defaultPoolData(), accounts: [a1, a2] }
  const k1 = keyEntry('k1')
  const k2 = keyEntry('k2')
  const keys = keyPool([k1, k2])
  const order = ['gemini_key:k1', 'a1', 'gemini_key:k2', 'a2']
  const cfg = baseCfg({ authMode: 'pool_fallback', poolSelectionPolicy: 'manual_order', credentialOrder: order })

  // 1. Gemini picks #1 k1 cleanly with fallback: false
  const firstGem = resolveWaterfallRoute({ cfg, poolData: data, keyPool: keys, family: 'google', model: 'gemini-4-hydrogen', now })
  assert.equal(firstGem.kind, 'selected')
  if (firstGem.kind === 'selected' && firstGem.tier === 'gemini_api_key') {
    assert.equal(firstGem.key.id, 'k1')
    assert.equal(firstGem.fallback, false)
  }

  // 2. Non-Gemini models skip #1 k1 and pick #2 a1 with zero silent downgrade
  for (const [family, model] of [
    ['anthropic', 'claude-opus-4-6-thinking'],
    ['google', 'gemini-pro-orchestrator-neon'],
    ['argon', 'gemini-4-argon-high'],
    ['openai', 'gpt-oss-120b'],
  ] as const) {
    const nonGem = resolveWaterfallRoute({ cfg, poolData: data, keyPool: keys, family, model, now })
    assert.equal(nonGem.kind, 'selected')
    if (nonGem.kind === 'selected' && nonGem.tier === 'pool_free') {
      assert.equal(nonGem.account.id, 'a1')
      assert.equal(nonGem.fallback, false)
    } else {
      assert.fail(`expected pool_free a1 for ${model}`)
    }
  }

  // 3. Cool down k1 -> moves to #2 a1
  k1.cooldownUntil = now + 60_000
  const step2 = resolveWaterfallRoute({ cfg, poolData: data, keyPool: keys, family: 'google', model: 'gemini-4-hydrogen', now })
  assert.equal(step2.kind === 'selected' && step2.tier === 'pool_free' && step2.account.id, 'a1')

  // 4. Exhaust a1 -> moves to #3 k2 (fallback: true because OAuth a1 is ahead)
  a1.cooldowns.google = { cooldownUntil: now + 600_000, reason: 'quota', consecutiveFailures: 1 }
  const step3 = resolveWaterfallRoute({ cfg, poolData: data, keyPool: keys, family: 'google', model: 'gemini-4-hydrogen', now })
  assert.equal(step3.kind, 'selected')
  if (step3.kind === 'selected' && step3.tier === 'gemini_api_key') {
    assert.equal(step3.key.id, 'k2')
    assert.equal(step3.fallback, true)
  }

  // 5. Cool down k2 -> moves to #4 a2
  k2.cooldownUntil = now + 60_000
  const step4 = resolveWaterfallRoute({ cfg, poolData: data, keyPool: keys, family: 'google', model: 'gemini-4-hydrogen', now })
  assert.equal(step4.kind === 'selected' && step4.tier === 'pool_free' && step4.account.id, 'a2')

  // 6. Exhaust a2 -> falls back to L2 AI Credits
  a2.cooldowns.google = { cooldownUntil: now + 600_000, reason: 'quota', consecutiveFailures: 1 }
  const step5 = resolveWaterfallRoute({ cfg, poolData: data, keyPool: keys, family: 'google', model: 'gemini-4-hydrogen', now })
  assert.equal(step5.kind === 'selected' && step5.tier === 'pool_credits' && step5.fallback, true)

  // 7. k1 cooldown expires (even with automatic activeAccountIds.google='a2' and manualPinAt from reset) -> recovers back to #1 k1
  delete k1.cooldownUntil
  data.activeAccountIds = { google: 'a2' }
  data.manualPinAt = now - 5_000
  const recovered = resolveWaterfallRoute({ cfg, poolData: data, keyPool: keys, family: 'google', model: 'gemini-4-hydrogen', now: now + 1000 })
  assert.equal(recovered.kind === 'selected' && recovered.tier === 'gemini_api_key' && recovered.key.id, 'k1')

  // 8. Explicit manual pin: OAuth pin on anthropic survives a newer key pin, while Gemini respects latest explicit pin
  delete a1.cooldowns.google
  delete a2.cooldowns.google
  delete k2.cooldownUntil
  data.activeAccountIds = { google: 'a2', anthropic: 'a2' }
  data.manualPinAtByFamily = { google: now + 1000, anthropic: now + 1000 }
  const pinnedOAuth = resolveWaterfallRoute({ cfg, poolData: data, keyPool: keys, family: 'google', model: 'gemini-4-hydrogen', now: now + 1000 })
  assert.equal(pinnedOAuth.kind === 'selected' && pinnedOAuth.tier === 'pool_free' && pinnedOAuth.account.id, 'a2')

  keys.activeKeyId = 'k2'
  keys.manualPinAt = now + 2000
  const pinnedKey = resolveWaterfallRoute({ cfg, poolData: data, keyPool: keys, family: 'google', model: 'gemini-4-hydrogen', now: now + 2000 })
  assert.equal(pinnedKey.kind === 'selected' && pinnedKey.tier === 'gemini_api_key' && pinnedKey.key.id, 'k2')
  const claudePin = resolveWaterfallRoute({ cfg, poolData: data, keyPool: keys, family: 'anthropic', model: 'claude-opus-4-6-thinking', now: now + 2000 })
  assert.equal(claudePin.kind === 'selected' && claudePin.tier === 'pool_free' && claudePin.account.id, 'a2')
})
