import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { siblingAliases } from '../../src/common/account-duplicates.ts'
import {
  baseModelSlug,
  effectiveFamilyQuota,
  needsAuthReverify,
  type ManagedAccount,
} from '../../src/common/pool-types.ts'
import { isAuthoritativeAuthError, defaultConfig } from '../../src/common/types.ts'
import { AccountAuthFlags } from '../../src/domain/accounts/auth-state.ts'
import { reconcileCooldownsFromQuota } from '../../src/domain/accounts/cooldown-reconcile.ts'
import { orderByExpiry } from '../../src/domain/accounts/selection.ts'
import { PoolStore } from '../../src/domain/accounts/store.ts'
import { hasRefreshToken } from '../../src/domain/credentials/backup.ts'
import { isNonConsumerCredential } from '../../src/domain/credentials/docs.ts'
import { AsyncMutex } from '../../src/domain/credentials/mutex.ts'
import { computeQuotaPacing } from '../../src/common/quota-pacing.ts'
import { foldEfforts, resolveModelSlug } from '../../src/domain/models/parse.ts'
import { accountsOfferingModel, quotaModelsForAccount } from '../../src/domain/models/quota-catalog.ts'
import { runStaggered } from '../../src/features/quota/sweep.ts'
import { planWarmupTargets, toCliWarmupModel } from '../../src/features/warmup/policy.ts'
import { WarmupHistoryStore } from '../../src/features/warmup/history.ts'
import { WarmupService } from '../../src/features/warmup/service.ts'
import { ModelCatalog } from '../../src/host/models.ts'
import { AccountPoolManager } from '../../src/host/pool.ts'

function mkAcc(overrides: Partial<ManagedAccount> & { id: string }): ManagedAccount {
  return {
    alias: overrides.id,
    dir: `/tmp/${overrides.id}`,
    enabled: true,
    createdAt: 0,
    cooldowns: {},
    quotas: {},
    ...overrides,
  }
}

test('Phase 1: isNonConsumerCredential allows agy 1.5.20 oauth-personal, protects GCP/projectId, and hasRefreshToken unwraps go-keyring', () => {
  assert.equal(isNonConsumerCredential(JSON.stringify({ auth_method: 'oauth-personal', token: { refresh_token: 'rt' } })), false)
  assert.equal(isNonConsumerCredential(JSON.stringify({ auth_method: 'consumer', token: { refresh_token: 'rt' } })), false)
  assert.equal(isNonConsumerCredential(JSON.stringify({ auth_method: 'oauth-personal', project_id: 'proj-1', token: { refresh_token: 'rt' } })), true)
  assert.equal(isNonConsumerCredential(JSON.stringify({ auth_method: 'oauth-business', token: { refresh_token: 'rt' } })), true)

  const wrapped = 'go-keyring-base64:' + Buffer.from(JSON.stringify({ token: { refresh_token: 'rt-1' } })).toString('base64')
  assert.equal(hasRefreshToken(wrapped), true)
  assert.equal(hasRefreshToken('go-keyring-base64:' + Buffer.from('{}').toString('base64')), false)
})

test('Phase 1: AsyncMutex release is idempotent and never allows concurrent barging', async () => {
  const mutex = new AsyncMutex()
  const r1 = await mutex.acquire()
  r1()
  r1() // double release must be a no-op
  const r2 = await mutex.acquire()
  let thirdGranted = false
  const p3 = mutex.acquire().then((r) => { thirdGranted = true; r() })
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(thirdGranted, false)
  r2()
  await p3
  assert.equal(thirdGranted, true)
})

test('Phase 1: VALIDATION_REQUIRED is authoritative, excluded from background reverify, and never auto-cleared', () => {
  assert.equal(isAuthoritativeAuthError('403 PERMISSION_DENIED: VALIDATION_REQUIRED'), true)
  const acc = mkAcc({
    id: 'acc_v',
    authRequired: true,
    authError: 'VALIDATION_REQUIRED',
    authMarkedAt: 0,
  })
  assert.equal(needsAuthReverify(acc, Date.now(), 0), false)

  const data = { version: 1 as const, mode: 'sequential' as const, defaultCooldownMs: 60_000, maxCooldownMs: 60_000, accounts: [acc] }
  const flags = new AccountAuthFlags({ getData: () => data, persist: () => {}, authStrikes: new Map() })
  flags.clear('acc_v', false)
  assert.equal(acc.authRequired, true, 'automatic clear must not lift VALIDATION_REQUIRED')
  flags.clear('acc_v', true)
  assert.equal(acc.authRequired, undefined, 'forced user re-login lifts VALIDATION_REQUIRED')
})

test('Phase 1: orderByExpiry uses transitive quantized buckets and penalizes authStrikes', () => {
  const now = Date.parse('2026-12-01T00:00:00Z')
  const a = mkAcc({ id: 'a', quotas: { google: { weeklyResetTime: new Date(now + 10 * 60_000).toISOString(), weeklyFraction: 0.8 } } })
  const b = mkAcc({ id: 'b', quotas: { google: { weeklyResetTime: new Date(now + 10 * 60_000).toISOString(), weeklyFraction: 0.8 } } })
  const strikes = new Map<string, number>([['a', 1]])
  const ordered = orderByExpiry([a, b], [a, b], 'google', undefined, now, strikes)
  assert.equal(ordered[0]?.id, 'b', 'account without authStrikes ranks ahead of struck peer in same cohort')
})

test('Phase 1: reconcileCooldownsFromQuota never clears model cooldown when remainingFraction is unknown', () => {
  const now = Date.now()
  const acc = mkAcc({
    id: 'acc_m',
    modelCooldowns: {
      'gemini-3-1-flash-image': { cooldownUntil: now + 60_000, reason: '429', consecutiveFailures: 1, recordedAt: now - 5 * 60_000 },
    },
  })
  const changed = reconcileCooldownsFromQuota(acc, {}, {
    google: {
      updatedAt: now,
      models: [{ modelId: 'gemini-3.1-flash-image' }], // missing remainingFraction
    },
  }, now)
  assert.equal(changed, false)
  assert.ok(acc.modelCooldowns?.['gemini-3-1-flash-image'])
})

test('Phase 1: runStaggered reserves start timestamps synchronously across concurrent workers', async () => {
  const starts: number[] = []
  await runStaggered([1, 2, 3], 3, async () => {
    starts.push(Date.now())
    await new Promise((r) => setTimeout(r, 10))
  }, () => 40)
  assert.equal(starts.length, 3)
  assert.ok(starts[1]! - starts[0]! >= 30, `expected >=30ms gap between worker 0 & 1, got ${starts[1]! - starts[0]!}`)
  assert.ok(starts[2]! - starts[1]! >= 30, `expected >=30ms gap between worker 1 & 2, got ${starts[2]! - starts[1]!}`)
})

test('Phase 1: warmup fixes — max/xhigh slugs, +15s post-reset guard, 429 banner rejection, per-target budget, isBusy yield, updatedAt observation', async () => {
  assert.equal(toCliWarmupModel('claude-opus-5-5-max'), 'claude-opus-5-5')
  assert.equal(toCliWarmupModel('claude-sonnet-5-5-xhigh'), 'claude-sonnet-5-5')
  assert.equal(baseModelSlug('claude-opus-5-5-max'), 'claude-opus-5-5')
  assert.equal(resolveModelSlug('claude-opus-5-5-max'), 'claude-opus-5-5')

  const now = Date.parse('2026-12-01T12:00:00Z')
  const accBeforeReset = mkAcc({
    id: 'acc_w',
    quotas: {
      google: {
        remainingFraction: 1,
        weeklyFraction: 1,
        // 30s before resetTime — old code fired prematurely (-60s); new code waits until +15s after reset.
        weeklyResetTime: new Date(now + 30_000).toISOString(),
        updatedAt: now,
      },
    },
  })
  const beforePlan = planWarmupTargets({
    account: accBeforeReset,
    force: false,
    configuredModels: ['gemini-4-hydrogen'],
    windows: 'weekly',
    now,
    isCoolingDown: () => false,
  })
  assert.equal(beforePlan.kind, 'skip', 'must not trigger warmup 30s before weeklyResetTime')

  // Multi-family per-target budget + 429 exit-0 rejection + isBusy yield
  const dir = mkdtempSync(join(tmpdir(), 'agy-p1-warmup-'))
  try {
    const multiFamAcc = mkAcc({
      id: 'acc_mf',
      quotas: {
        google: { remainingFraction: 1, weeklyFraction: 1, weeklyResetTime: new Date(now - 30_000).toISOString(), updatedAt: now },
        anthropic: { remainingFraction: 1, weeklyFraction: 1, weeklyResetTime: new Date(now - 30_000).toISOString(), updatedAt: now },
        openai: { remainingFraction: 1, weeklyFraction: 1, weeklyResetTime: new Date(now - 30_000).toISOString(), updatedAt: now },
      },
    })
    const pool = { getAccounts: () => [multiFamAcc], markAuthRequired: () => {}, recordSuccess: () => {}, recordModelSuccess: () => {} }
    let probes = 0
    let busy = true
    const svc = new WarmupService(
      pool as unknown as AccountPoolManager,
      undefined,
      () => '',
      () => '1.5.20',
      () => ({ ...defaultConfig(), autoWarmup: true, warmupMaxProbesPerRun: 2, warmupModels: ['gemini-4-hydrogen', 'claude-sonnet-5-5', 'gpt-oss-120b-medium'] }),
      () => {},
      new WarmupHistoryStore(join(dir, 'h.json')),
      {
        bin: () => '/fake/agy',
        sleep: async () => {},
        isBusy: () => busy,
        runCliProbe: async () => {
          probes++
          if (probes === 1) {
            return { code: 0, stdout: JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'Individual quota reached. Resets in 2h.', usage: { total_tokens: 10 } } }), stderr: '', durationMs: 5 }
          }
          return { code: 0, stdout: JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'hi', usage: { total_tokens: 10 } } }), stderr: '', durationMs: 5 }
        },
      },
    )
    const deferred = await svc.runScheduledWarmup(now)
    assert.equal(deferred.length, 0, 'scheduled warmup must defer while foreground runs are busy')

    busy = false
    const res = await svc.warmupAllAccounts({ force: false, now })
    assert.equal(probes, 2, 'warmupMaxProbesPerRun=2 must cap probes per target across a 3-family account')
    assert.equal(res[0]?.success, false, '429 quota banner with exit code 0 must NOT be classified as warmup success')
    assert.equal(res[1]?.success, true)
    assert.equal(res[2]?.skipped, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Phase 1: catalog fixes — (Extra) label stripping, noise filtering, virtual orchestrators, ACP ingestion, and no Argon bleed to Free accounts', () => {
  const folded = foldEfforts([
    { slug: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
    { slug: 'gemini-4-hydrogen-xhigh', label: 'Gemini 4 Hydrogen (Extra)' },
  ])
  assert.equal(folded[0]?.name, 'Gemini 4 Hydrogen')
  assert.deepEqual(folded[0]?.efforts, ['high', 'xhigh'])

  const proAcc = mkAcc({
    id: 'acc_pro',
    quotas: {
      google: {
        description: 'Gemini Models (Gemini 4 Argon)',
        models: [
          { modelId: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)' },
          { modelId: 'gemini-4-hydrogen-sonar', displayName: 'sonar' },
          { modelId: 'gemini-3.1-flash-image', displayName: 'image' },
          { modelId: 'gemini-4-hydrogen-tiered', displayName: 'tiered' },
        ],
      },
    },
  })
  const rows = quotaModelsForAccount(proAcc)
  assert.deepEqual(rows.map((r) => r.slug), ['gemini-4-neon-high'])
  assert.deepEqual(accountsOfferingModel([proAcc], 'gemini-pro-orchestrator-neon'), ['acc_pro'])
  assert.deepEqual(accountsOfferingModel([proAcc], 'gemini-pro-orchestrator-argon'), ['acc_pro'])
  assert.equal(effectiveFamilyQuota(proAcc, 'argon')?.description, 'Gemini Models (Gemini 4 Argon)')

  const catalog = new ModelCatalog(async () => ({ stdout: '', stderr: '' }), [], 60_000)
  catalog.ingestAcpModels(['gemini-4-argon-high', 'gemini-4-argon-low', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh'])
  const freeAcc = mkAcc({ id: 'acc_free', quotas: {} })
  const freeModels = catalog.getModelsForAccount(freeAcc)
  assert.equal(freeModels.some((m) => m.id.includes('argon')), false, 'Free account must not inherit Argon from shared this.current')
})

test('Phase 1: siblingAliases with identical aliases, sweepStaleStaging minAgeMs, and non-mutating PoolStore 3-way merge', () => {
  const dupA = mkAcc({ id: 'acc_1', alias: 'Backup', email: 'same@example.com' })
  const dupB = mkAcc({ id: 'acc_2', alias: 'Backup', email: 'same@example.com' })
  assert.deepEqual(siblingAliases(dupA, [dupA, dupB]), ['Backup (acc_2)'])

  const dir = mkdtempSync(join(tmpdir(), 'agy-p1-pool-'))
  try {
    const pool = new AccountPoolManager(dir)
    const freshStaging = join(dir, 'staging_fresh')
    const oldStaging = join(dir, 'staging_old')
    mkdirSync(freshStaging, { recursive: true })
    mkdirSync(oldStaging, { recursive: true })
    const oldDate = new Date(Date.now() - 60 * 60_000)
    utimesSync(oldStaging, oldDate, oldDate)
    assert.equal(pool.sweepStaleStaging(), 1, 'sweepStaleStaging must preserve active <30m staging dirs and remove old ones')

    // PoolStore 3-way merges enabled + modelCooldowns across concurrent hosts
    const storeA = new PoolStore(dir)
    const loadedA = storeA.load().data
    storeA.snapshot(loadedA)
    const accId = loadedA.accounts[0]!.id
    storeA.markKnown(accId)
    const storeB = new PoolStore(dir)
    const loadedB = storeB.load().data
    storeB.snapshot(loadedB)
    storeB.markKnown(accId)
    loadedB.accounts[0]!.enabled = false
    loadedB.accounts[0]!.modelCooldowns = { 'gemini-3-1-flash-image': { cooldownUntil: Date.now() + 60_000, reason: '429', consecutiveFailures: 1 } }
    storeB.persist(loadedB)
    loadedA.accounts[0]!.alias = 'Renamed'
    const afterA = storeA.persist(loadedA)
    assert.equal(afterA.accounts[0]!.enabled, false, 'concurrent enabled=false on disk must survive 3-way merge')
    assert.ok(afterA.accounts[0]!.modelCooldowns?.['gemini-3-1-flash-image'], 'concurrent modelCooldowns must survive 3-way merge')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('computeQuotaPacing treats sliding-idle full windows with resetTime as unactivated when flagged', () => {
  const now = Date.parse('2026-12-01T15:00:00Z')
  const reset = new Date(now + 5 * 3_600_000).toISOString()
  assert.equal(computeQuotaPacing(1, reset, 5 * 3_600_000, now, { unactivated: true }).status, 'unactivated')
  // Once consumed below 100%, unactivated flag never suppresses active pacing.
  assert.notEqual(computeQuotaPacing(0.8, reset, 5 * 3_600_000, now, { unactivated: true }).status, 'unactivated')
})
