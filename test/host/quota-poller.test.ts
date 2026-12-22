import assert from 'node:assert/strict'
import test from 'node:test'
import { createQuotaPoller } from '../../src/host/quota-poller.ts'
import { isAccountQuotaFreshForBoot, sweepPoolQuotas } from '../../src/features/quota/pool-sweep.ts'
import type { ManagedAccount } from '../../src/common/pool-types.ts'

test('quota refresh does not wait for the startup version probe', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const bootFlags: Array<boolean | undefined> = []
  const poller = createQuotaPoller({
    getConfig: () => ({ enabled: true, quotaPollIntervalMs: 60_000 }),
    getArgonSignature: () => '',
    refreshAllQuotas: async (isBoot) => { bootFlags.push(isBoot) },
    notifyPicker: () => {},
  })
  try {
    poller.sync()
    t.mock.timers.tick(5_000)
    for (let i = 0; i < 6; i++) await Promise.resolve()
    assert.deepEqual(bootFlags, [true])
    t.mock.timers.tick(60_000)
    for (let i = 0; i < 6; i++) await Promise.resolve()
    assert.deepEqual(bootFlags, [true, false])
  } finally {
    poller.stop()
  }
})

test('boot sweep skips fresh accounts while polling stale, unpolled, or just-reset accounts', async () => {
  const now = Date.now()
  const fresh: ManagedAccount = {
    id: 'acc_fresh', alias: 'Fresh', dir: '', enabled: true, createdAt: 1, cooldowns: {},
    quotas: { google: { updatedAt: now - 60_000, remainingFraction: 0.9, resetTime: new Date(now + 3_600_000).toISOString() } },
  } as ManagedAccount
  const stale: ManagedAccount = {
    id: 'acc_stale', alias: 'Stale', dir: '', enabled: true, createdAt: 1, cooldowns: {},
    quotas: { google: { updatedAt: now - 3_600_000, remainingFraction: 0.9 } },
  } as ManagedAccount
  const justReset: ManagedAccount = {
    id: 'acc_reset', alias: 'Reset', dir: '', enabled: true, createdAt: 1, cooldowns: {},
    quotas: { google: { updatedAt: now - 60_000, remainingFraction: 0.1, resetTime: new Date(now - 1_000).toISOString() } },
  } as ManagedAccount
  const empty: ManagedAccount = {
    id: 'acc_empty', alias: 'Empty', dir: '', enabled: true, createdAt: 1, cooldowns: {}, quotas: {},
  } as ManagedAccount

  assert.equal(isAccountQuotaFreshForBoot(fresh, now, 30 * 60_000), true)
  assert.equal(isAccountQuotaFreshForBoot(stale, now, 30 * 60_000), false)
  assert.equal(isAccountQuotaFreshForBoot(justReset, now, 30 * 60_000), false)
  assert.equal(isAccountQuotaFreshForBoot(empty, now, 30 * 60_000), false)

  const polled: string[] = []
  await sweepPoolQuotas({
    pool: {
      dir: '',
      getAccounts: () => [fresh, stale, justReset, empty],
      getAccount: () => undefined,
      healAuthFlagsFromQuota: () => [],
      noteAuthReverifyAttempt: () => {},
      resetAccountIdentity: () => {},
    },
    refreshAccountQuota: async (acc) => { polled.push(acc.id); return null },
    proxyOf: () => undefined,
    detectEmailFromLogs: () => undefined,
    readStoredPrimaryEmail: () => undefined,
    systemHome: () => '',
    now: () => now,
  }, false, { minStaleMs: 30 * 60_000 })
  assert.deepEqual(polled, ['acc_stale', 'acc_reset', 'acc_empty'])
})
