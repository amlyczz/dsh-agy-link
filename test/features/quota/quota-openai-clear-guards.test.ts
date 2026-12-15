import assert from 'node:assert/strict'
import test from 'node:test'
import { rmSync } from 'node:fs'
import { refreshAccountQuotaPipeline } from '../../../src/features/quota/refresh.ts'
import { reconcileRestFamilyGroups } from '../../../src/features/quota/refresh-steps.ts'
import { makeTempPool } from './quota-fixtures.ts'

const OPENAI_QUOTA = { remainingFraction: 0.6, resetTime: '2026-12-20T00:00:00Z', updatedAt: Date.now() }

function seedOpenaiQuota(): { dir: string; pool: ReturnType<typeof makeTempPool>['pool']; id: string } {
  const { dir, pool } = makeTempPool('agy-quota-openai-guard-')
  const acc = pool.createAccountSlot('gpt-row')
  pool.setAccountEnabled(acc.id, true)
  pool.setActiveAccount(acc.id)
  pool.updateAccountQuotas(acc.id, { openai: OPENAI_QUOTA })
  return { dir, pool, id: acc.id }
}

test('partial CLI /usage snapshot never clears a cached openai quota row', async () => {
  const { dir, pool, id } = seedOpenaiQuota()
  try {
    const acc = pool.getAccount(id)!
    let groups: Array<{ displayName: string; buckets?: Array<{ bucketId: string; window: string; remainingFraction: number; resetTime: string }> }> = [
      { displayName: 'Gemini Models' },
    ]
    const run = () => refreshAccountQuotaPipeline({
      pool,
      shouldUseCli: () => true,
      readCliUsageFamilies: async () => ({
        google: { remainingFraction: 1, resetTime: '2026-12-12T00:00:00Z', updatedAt: Date.now(), description: 'Gemini Models' },
      }),
      lastCliUsageGroups: () => groups,
      lastCliUsageAuthoritative: () => true,
      getValidAccessToken: async () => null,
      proxyFor: () => undefined,
      fetchUserInfo: async () => null,
      fetchQuotaSummary: async () => null,
      fetchAvailableModels: async () => null,
      fetchUserQuota: async () => null,
      getTokenFilePath: () => '',
      detectEmailFromLogs: () => undefined,
      readPrimaryCredential: () => null,
      writePrimaryCredential: () => true,
      credentialFingerprint: () => null,
    }, acc, true)
    await run()
    assert.deepEqual(pool.getAccount(id)?.quotas?.openai, OPENAI_QUOTA, 'incomplete group buckets must not delete the GPT row')
    groups = [
      { displayName: 'Gemini Models', buckets: [{ bucketId: 'g-5h', window: '5h', remainingFraction: 1, resetTime: '2026-12-12T00:00:00Z' }] },
    ]
    await run()
    assert.equal(pool.getAccount(id)?.quotas?.openai, undefined, 'a complete authoritative CLI snapshot may clear the omitted GPT row')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('REST summary only clears openai quota when it is authoritative and complete', () => {
  const { dir, pool, id } = seedOpenaiQuota()
  try {
    const acc = pool.getAccount(id)!
    const groups = [{ displayName: 'Gemini Models', buckets: [{ bucketId: 'g-5h', displayName: 'Gemini 5h' }] }]
    const deps = { pool } as never
    reconcileRestFamilyGroups(deps, acc, null, groups, {}, {}, true)
    assert.deepEqual(pool.getAccount(id)?.quotas?.openai, OPENAI_QUOTA, 'missing summary.groups is ambiguous and must preserve the GPT row')
    reconcileRestFamilyGroups(deps, acc, { groups }, groups, {}, {}, true)
    assert.equal(pool.getAccount(id)?.quotas?.openai, undefined, 'a complete recognized authoritative summary without GPT may clear the row')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
