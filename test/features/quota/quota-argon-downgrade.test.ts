import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AccountPoolManager } from '../../../src/host/pool.ts'
import { ModelCatalog } from '../../../src/host/models.ts'
import { SessionStore } from '../../../src/host/sessions.ts'
import { runBootHygiene } from '../../../src/host/boot-hygiene.ts'

const STALE_PRO_MODELS = [
  { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high'] },
  { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', efforts: ['low', 'medium', 'high'] },
]

function makeTempPool(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const pool = new AccountPoolManager(dir)
  return { dir, pool }
}

test('PoolStore silently strips legacy Argon and OpenAI fields from pool.json on load and boot hygiene drops stale Pro catalog', (t) => {
  const { dir, pool } = makeTempPool('agy-legacy-families-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const acc = pool.createAccountSlot('free-user')

  const poolFile = join(dir, 'pool.json')
  const rawPool = JSON.parse(readFileSync(poolFile, 'utf8')) as {
    accounts: Array<Record<string, unknown>>
    activeAccountIds?: Record<string, string>
    manualPinAtByFamily?: Record<string, number>
  }
  const target = rawPool.accounts.find((a) => a.id === acc.id)!
  target.planTier = 'free'
  target.dedicatedGroups = ['argon', 'openai']
  target.quotas = {
    google: { weeklyFraction: 0.99, description: 'Models within this group: Gemini 4 Hydrogen', updatedAt: Date.now() },
    argon: { weeklyFraction: 0.5, updatedAt: Date.now() },
    openai: { weeklyFraction: 0.5, updatedAt: Date.now() },
  }
  target.cooldowns = {
    argon: { cooldownUntil: Date.now() + 3_600_000, reason: 'legacy', consecutiveFailures: 1 },
    openai: { cooldownUntil: Date.now() + 3_600_000, reason: 'legacy', consecutiveFailures: 1 },
  }
  target.quotaGateClearedAt = { argon: Date.now(), openai: Date.now() }
  rawPool.activeAccountIds = { google: acc.id, argon: acc.id, openai: acc.id }
  rawPool.manualPinAtByFamily = { google: 100, argon: 200, openai: 300 }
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
  assert.equal('argon' in cleaned.quotas, false)
  assert.equal('openai' in cleaned.quotas, false)
  assert.equal('argon' in cleaned.cooldowns, false)
  assert.equal('openai' in cleaned.cooldowns, false)
  assert.equal(cleaned.quotaGateClearedAt, undefined)
  assert.equal(cleaned.dedicatedGroups, undefined)
  assert.equal('argon' in (reloaded.getPoolData().activeAccountIds ?? {}), false)
  assert.equal('openai' in (reloaded.getPoolData().activeAccountIds ?? {}), false)
  assert.equal('argon' in (reloaded.getPoolData().manualPinAtByFamily ?? {}), false)
  assert.equal('openai' in (reloaded.getPoolData().manualPinAtByFamily ?? {}), false)
  assert.equal(catalog.hasAccountCatalog(acc.id), false, 'boot hygiene must drop stale Pro catalog for Free account')
})

test('AccountPoolManager.batch coalesces multiple mutations into one persist cycle', (t) => {
  const { dir, pool } = makeTempPool('agy-batch-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const acc = pool.createAccountSlot('b1')
  let changes = 0
  pool.onChange = () => { changes++ }

  pool.batch(() => {
    pool.noteDedicatedGroup(acc.id, 'anthropic')
    pool.forgetDedicatedGroup(acc.id, 'anthropic')
    pool.noteQuotaUnavailable(acc.id, { reason: 'partial', since: 1, retryAfter: 2 })
    pool.clearQuotaUnavailable(acc.id)
    pool.updateAccountQuotas(acc.id, { google: { remainingFraction: 0.9, updatedAt: Date.now() } })
  })

  assert.equal(changes, 1)
})
