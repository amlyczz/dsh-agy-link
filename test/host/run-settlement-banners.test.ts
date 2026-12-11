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

test('settlement selects the strongest banner and applies native account-health mutations', () => {
  const calls: Array<[string, string?]> = []
  const pool: SettlementPool = {
    advanceAccount: () => { calls.push(['advance']); return null },
    markAuthRequired: (_id, reason) => { calls.push(['quarantine', reason]) },
    noteAuthFailure: (_id, reason) => { calls.push(['strike', reason]); return false },
    recordFailure: () => { calls.push(['cooldown']) },
  }
  const account: ManagedAccount = { id: 'one', alias: 'one', dir: '', enabled: true, createdAt: 0, cooldowns: {}, quotas: {} }
  const quota = '⚠ agent executor error: RESOURCE_EXHAUSTED'
  const auth = '⚠ agent executor error: HTTP error 401'
  const license = '⚠ agent executor error: invalid license'
  const actionUrl = 'https://accounts.google.com/signin/continue?plt=' + 'v'.repeat(400)
  const validation = '⚠ agent executor error: VALIDATION_REQUIRED; verify your account: ' + actionUrl
  const settle = (text: string, resultError: string) => settleRunFailure(pool, account, 'google', undefined, {
    text, resultText: text, resultError, resultOk: false, rawErr: text,
  })
  for (const banner of [
    '⚠ agent executor error: fatal schema violation; upstream 502 Bad Gateway',
    '⚠ agent executor error: invalid request; connection reset or broken pipe (503)',
  ]) {
    assert.equal(settle('partial output', banner)?.kind, 'non_consumable')
    assert.deepEqual(calls.splice(0), [])
  }
  for (const evidence of ['invalid_grant', 'token_revoked', 'invalid_client']) {
    const banner = '⚠ agent executor error: ' + evidence + '; connection reset'
    assert.equal(settle(quota, banner)?.kind, 'auth')
    assert.match(calls[0]?.[1] ?? '', new RegExp(evidence))
    assert.deepEqual(calls.splice(0).map(([method]) => method), ['quarantine', 'advance'])
  }
  assert.equal(settle(quota, auth)?.kind, 'auth')
  assert.deepEqual(calls.splice(0).map(([method]) => method), ['strike', 'advance'])
  for (const lower of [quota, auth]) {
    assert.equal(settle(lower, license)?.kind, 'non_consumable')
    assert.deepEqual(calls.splice(0), [])
    assert.equal(settle(lower, validation)?.kind, 'validation_required')
    assert.ok(calls[0]?.[1]?.includes(actionUrl))
    assert.deepEqual(calls.splice(0).map(([method]) => method), ['quarantine'])
  }
})
