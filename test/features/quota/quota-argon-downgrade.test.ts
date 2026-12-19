import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { accountHasArgon, type ManagedAccount } from '../../../src/common/pool-types.ts'
import { accountKnownFamilies } from '../../../src/common/quota-bench.ts'
import { isStaleAccountCatalog } from '../../../src/domain/models/catalog-merge.ts'
import { refreshAccountQuotaPipeline } from '../../../src/features/quota/refresh.ts'
import { runBootHygiene } from '../../../src/host/boot-hygiene.ts'
import { ModelCatalog } from '../../../src/host/models.ts'
import { AccountPoolManager } from '../../../src/host/pool.ts'
import { SessionStore } from '../../../src/host/sessions.ts'
import { makeTempPool, writeAccountToken } from './quota-fixtures.ts'

const STALE_PRO_MODELS = [
  { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high'] },
  { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', efforts: ['low', 'medium', 'high'] },
  { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', efforts: ['low', 'medium', 'high'] },
  { id: 'gemini-pro-orchestrator-argon', name: 'Orchestrator (Argon)', efforts: null },
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high'] },
]

test('Free downgraded account with stale Pro catalog never claims Argon (jack regression)', () => {
  const now = Date.now()
  const jack: ManagedAccount = {
    id: 'acc_jack',
    alias: 'jack',
    dir: '/tmp/jack',
    enabled: true,
    createdAt: 1,
    planTier: 'free',
    planTierSource: 'acp',
    cooldowns: {},
    quotas: {
      google: {
        weeklyFraction: 0.99,
        weeklyResetTime: new Date(now + 6 * 86_400_000).toISOString(),
        description: 'Models within this group: Gemini 4 Hydrogen',
        updatedAt: now,
      },
    },
  }
  const staleCatalog = { source: 'discovered' as const, models: STALE_PRO_MODELS, discoveredAt: now }
  assert.equal(accountHasArgon(jack, null, staleCatalog), false)
  assert.deepEqual(accountKnownFamilies(jack), ['google'])
  assert.equal(isStaleAccountCatalog(jack, staleCatalog), true)

  // Even before planTier is resolved, an explicit Gemini 4 Hydrogen-only description vetoes stale catalog Argon.
  const preTierJack: ManagedAccount = { ...jack, planTier: undefined, planTierSource: undefined }
  assert.equal(accountHasArgon(preTierJack, null, staleCatalog), false)
  assert.equal(isStaleAccountCatalog(preTierJack, staleCatalog), true)

  // The same holds for a description naming only Helium, whose label has no "Gemini 4".
  const heliumJack: ManagedAccount = {
    ...preTierJack,
    quotas: { google: { ...jack.quotas!.google!, description: 'Models within this group: Gemini Helium' } },
  }
  assert.equal(accountHasArgon(heliumJack, null, staleCatalog), false)
  assert.equal(isStaleAccountCatalog(heliumJack, staleCatalog), true)
})

test('setAccountPlanTier downgrade and REST no_summary_access purge Argon residue and invalidate cached catalog', async (t) => {
  const { dir, pool } = makeTempPool('agy-argon-downgrade-')
  const cacheFile = join(dir, 'model-catalog.json')
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const acc = pool.createAccountSlot('jack')
  writeAccountToken(acc.dir!, 'ya29.jack')
  pool.setAccountPlanTier(acc.id, 'pro', 'acp')
  pool.noteDedicatedGroup(acc.id, 'argon')
  pool.updateAccountQuotas(acc.id, {
    google: { remainingFraction: 0.9, resetTime: new Date(Date.now() - 60_000).toISOString(), updatedAt: Date.now() - 3_600_000 },
    argon: { weeklyFraction: 0.8, weeklyResetTime: new Date(Date.now() + 86_400_000).toISOString(), updatedAt: Date.now() - 3_600_000 },
  })
  pool.recordFailure(acc.id, 'argon', '429 Rate Limit')
  pool.setActiveAccount(acc.id, 'argon')

  const catalog = new ModelCatalog(
    async () => ({
      stdout: 'gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-pro-orchestrator-argon\tOrchestrator (Argon)',
      stderr: '',
    }),
    [],
    300_000,
    undefined,
    { cacheFile },
  )
  await catalog.forceRefresh(acc.id)
  assert.equal(catalog.hasAccountCatalog(acc.id), true)

  const invalidated: string[] = []
  pool.onPlanTierChanged = (a) => {
    if (catalog.invalidateAccount(a.id)) invalidated.push(a.id)
  }

  // Simulate REST refresh after Pro -> Free downgrade (summary refused with no_summary_access).
  await refreshAccountQuotaPipeline({
    pool,
    shouldUseCli: () => false,
    readCliUsageFamilies: async () => null,
    getValidAccessToken: async () => 'ya29.jack',
    proxyFor: () => undefined,
    fetchUserInfo: async () => ({ email: 'jack@example.com' }),
    fetchQuotaSummary: async () => null,
    fetchAvailableModels: async () => ({
      models: {
        'gemini-4-hydrogen-high': {
          displayName: 'Gemini 4 Hydrogen (High)',
          quotaInfo: { remainingFraction: 0.99, resetTime: new Date(Date.now() + 6 * 86_400_000).toISOString() },
        },
      },
    }),
    fetchUserQuota: async () => null,
    summaryFailure: () => ({ kind: 'no_summary_access' }),
    getTokenFilePath: () => '',
    detectEmailFromLogs: () => undefined,
    readPrimaryCredential: () => null,
    writePrimaryCredential: () => true,
    credentialFingerprint: () => null,
  }, pool.getAccount(acc.id)!, true)

  const updated = pool.getAccount(acc.id)!
  assert.equal(updated.planTier, 'free')
  assert.equal(updated.quotas.argon, undefined, 'stale Argon quota must be deleted on downgrade')
  assert.equal(updated.cooldowns.argon, undefined, 'stale Argon cooldown must be deleted on downgrade')
  assert.equal(pool.hasDedicatedGroup(acc.id, 'argon'), false)
  assert.equal(pool.getPoolData().activeAccountIds?.argon, undefined, 'orphaned activeAccountIds.argon cleared')
  assert.deepEqual(invalidated, [acc.id], 'stale Pro catalog invalidated on tier downgrade')
  assert.equal(catalog.hasAccountCatalog(acc.id), false)
})

test('runBootHygiene purges starter Argon residue and stale Pro catalog from disk on boot', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-boot-argon-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const pool = new AccountPoolManager(dir)
  const acc = pool.createAccountSlot('jack')
  writeAccountToken(acc.dir!, 'ya29.boot')

  // Seed legacy pre-fix state directly into pool.json + model-catalog.json.
  const poolFile = join(dir, 'pool.json')
  const rawPool = JSON.parse(readFileSync(poolFile, 'utf8')) as {
    accounts: Array<Record<string, unknown>>
    activeAccountIds?: Record<string, string>
  }
  const target = rawPool.accounts.find((a) => a.id === acc.id)!
  target.planTier = 'free'
  target.dedicatedGroups = ['argon']
  target.quotas = {
    google: { weeklyFraction: 0.99, description: 'Models within this group: Gemini 4 Hydrogen', updatedAt: Date.now() },
    argon: { weeklyFraction: 0.5, updatedAt: Date.now() },
  }
  rawPool.activeAccountIds = { google: acc.id, argon: acc.id }
  writeFileSync(poolFile, JSON.stringify(rawPool, null, 2))

  const cacheFile = join(dir, 'model-catalog.json')
  writeFileSync(cacheFile, JSON.stringify({
    version: 1,
    accounts: {
      [acc.id]: { source: 'discovered', models: STALE_PRO_MODELS, discoveredAt: Date.now() },
    },
  }))

  const reloaded = new AccountPoolManager(dir)
  const catalog = new ModelCatalog(async () => ({ stdout: '', stderr: '' }), [], 300_000, undefined, { cacheFile })
  const store = new SessionStore(join(dir, 'sessions.json'))
  runBootHygiene({ pool: reloaded, catalog, store, log: () => {}, getConfig: () => ({}) } as never)

  const cleaned = reloaded.getAccount(acc.id)!
  assert.equal(cleaned.quotas.argon, undefined, 'boot hygiene must purge Argon quota from Free account')
  assert.equal(reloaded.hasDedicatedGroup(acc.id, 'argon'), false)
  assert.equal(reloaded.getPoolData().activeAccountIds?.argon, undefined)
  assert.equal(catalog.hasAccountCatalog(acc.id), false, 'boot hygiene must drop stale Pro catalog for Free account')
})

test('AccountPoolManager.batch coalesces multiple mutations into one persist cycle', (t) => {
  const { dir, pool } = makeTempPool('agy-batch-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const acc = pool.createAccountSlot('b1')
  let changes = 0
  pool.onChange = () => { changes++ }

  pool.batch(() => {
    pool.noteDedicatedGroup(acc.id, 'argon')
    pool.forgetDedicatedGroup(acc.id, 'argon')
    pool.noteQuotaUnavailable(acc.id, { reason: 'partial', since: 1, retryAfter: 2 })
    pool.clearQuotaUnavailable(acc.id)
    pool.updateAccountQuotas(acc.id, { google: { remainingFraction: 0.9, updatedAt: Date.now() } })
  })

  assert.equal(changes, 1, 'batch must emit exactly one persist/onChange cycle')
})
