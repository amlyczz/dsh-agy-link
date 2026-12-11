import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ManagedAccount } from '../../src/common/pool-types.ts'
import { settleRunFailure, type SettlementPool } from '../../src/host/run-settlement.ts'

test('warning prose and transient banners leave the pool alone while terminal banners apply their own policy', () => {
  const mutations: string[] = []
  const pool: SettlementPool = {
    advanceAccount: () => { mutations.push('advance'); return null },
    markAuthRequired: () => { mutations.push('quarantine') },
    noteAuthFailure: () => { mutations.push('confirm auth failure'); return false },
    recordFailure: () => { mutations.push('cooldown') },
  }
  const account: ManagedAccount = { id: 'one', alias: 'one', dir: '', enabled: true, createdAt: 0, cooldowns: {}, quotas: {} }
  for (const [text, failure, expectedMutations] of [
    ['⚠ HTTP/2 is enabled in this example.', undefined, []],
    ['⚠ broken pipe\nThis was only an example.', undefined, []],
    ['⚠ rpc error: code = ABORTED desc = upstream rolled back', 'transient', []],
    ['⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials.', 'transient', []],
    ['⚠ agent executor error: HTTP error 401; upstream ABORTED', 'auth', ['confirm auth failure', 'advance']],
    ['⚠ agent executor error: code 429; upstream 502 Bad Gateway', 'quota', ['cooldown']],
    ['⚠ agent executor error: invalid license; upstream 502 Bad Gateway', 'non_consumable', []],
    ['⚠ agent executor error: TOS_VIOLATION; QUOTA_EXHAUSTED; upstream ABORTED', 'tos', ['quarantine']],
  ] as const) {
    const result = settleRunFailure(pool, account, 'google', undefined, { text, resultText: text, resultOk: true, rawErr: '' })
    assert.equal(result?.kind, failure, text)
    assert.deepEqual(mutations.splice(0), expectedMutations, text)
  }
})
