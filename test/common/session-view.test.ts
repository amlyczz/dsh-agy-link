// The header badge must describe the FAMILY the session's model belongs to.
import test from 'node:test'
import assert from 'node:assert/strict'

import { buildSessionView } from '../../src/common/session-view.ts'
import type { AccountPoolData, ManagedAccount } from '../../src/common/pool-types.ts'

const RESET_FUTURE = new Date(Date.now() + 6 * 86_400_000).toISOString()
const RESET_PAST = new Date(Date.now() - 3 * 3_600_000).toISOString()

function account(over: Partial<ManagedAccount> & { id: string }): ManagedAccount {
  return {
    alias: over.id,
    dir: '',
    enabled: true,
    createdAt: 1,
    cooldowns: {},
    ...over,
  } as ManagedAccount
}

const dao = account({
  id: 'acc_dao',
  alias: 'dao',
  email: 'dao@example.com',
  quotas: {
    google: { remainingFraction: 0.98, weeklyFraction: 0.56, resetTime: RESET_FUTURE, updatedAt: Date.now() },
    anthropic: { weeklyFraction: 0.99, weeklyResetTime: RESET_FUTURE, updatedAt: Date.now() },
  },
})

const ele = account({
  id: 'acc_ele',
  alias: 'ele',
  email: 'ele@example.com',
  quotas: {
    google: { remainingFraction: 0.95, weeklyFraction: 0.13, resetTime: RESET_FUTURE, updatedAt: Date.now() },
    anthropic: { weeklyFraction: 0.58, weeklyResetTime: RESET_FUTURE, updatedAt: Date.now() },
  },
})

const accounts = [dao, ele]

const poolData: AccountPoolData = {
  version: 1,
  mode: 'sequential',
  defaultCooldownMs: 900_000,
  maxCooldownMs: 3_600_000,
  activeAccountIds: { google: 'acc_dao', anthropic: 'acc_ele' },
  resolvedActiveAccountIds: { google: 'acc_dao', anthropic: 'acc_ele' },
  lastActiveAccountId: 'acc_dao',
  accounts,
}

test('a Claude session reports the Claude account and its weekly book', () => {
  const view = buildSessionView({ poolData, accounts, model: 'claude-sonnet-5-5' })
  assert.equal(view.family, 'anthropic')
  assert.equal(view.accountId, 'acc_ele', 'the anthropic pointer, not the google one')
  assert.equal(view.alias, 'ele')
  assert.equal(view.percent, 58, "ele's Claude weekly — never dao's Gemini 98%")
  assert.equal(view.window, 'weekly')
  assert.equal(view.source, 'session')
  assert.equal(view.cooling, false)
  assert.equal(view.eligible, true)
})

test('a Gemini session still reports the google account and its 5-hour window', () => {
  const view = buildSessionView({ poolData, accounts, model: 'gemini-4-pro' })
  assert.equal(view.family, 'google')
  assert.equal(view.accountId, 'acc_dao')
  assert.equal(view.percent, 98)
  assert.equal(view.window, 'five-hour')
  assert.equal(view.source, 'session')
})

test('an absent Claude row stays unknown instead of borrowing the Gemini reading', () => {
  const noClaude = account({
    id: 'acc_ele',
    alias: 'ele',
    quotas: { google: { remainingFraction: 0.95, weeklyFraction: 0.95, resetTime: RESET_FUTURE, updatedAt: Date.now() } },
  })
  const view = buildSessionView({
    poolData: { ...poolData, activeAccountIds: { anthropic: 'acc_ele' }, resolvedActiveAccountIds: { anthropic: 'acc_ele' } },
    accounts: [noClaude],
    model: 'claude-sonnet-5-5',
  })
  assert.equal(view.accountId, 'acc_ele')
  assert.equal(view.percent, null, 'no anthropic data means no percentage')
  assert.equal(view.window, 'none')
})

test('this session\'s sticky account outranks another account\'s pin', () => {
  const view = buildSessionView({
    poolData,
    accounts,
    model: 'claude-sonnet-5-5',
    stickyAccountId: 'acc_dao',
  })
  assert.equal(view.accountId, 'acc_dao', 'the session really ran on dao for anthropic')
  assert.equal(view.percent, 99, "dao's own anthropic reading")
  assert.equal(view.source, 'session')
})

test('an unpinned family is reported as a prediction, never as "in use"', () => {
  const view = buildSessionView({
    poolData: {
      ...poolData,
      activeAccountIds: { google: 'acc_dao' },
      resolvedActiveAccountIds: { google: 'acc_dao', anthropic: 'acc_ele' },
    },
    accounts,
    model: 'claude-sonnet-5-5',
  })
  assert.equal(view.accountId, 'acc_ele')
  assert.equal(view.source, 'predicted')
})

test('a stale pin is not announced: the eligible pick is shown as predicted', () => {
  const view = buildSessionView({
    poolData: {
      ...poolData,
      activeAccountIds: { google: 'acc_dao', anthropic: 'acc_gone' },
      resolvedActiveAccountIds: { google: 'acc_dao', anthropic: 'acc_ele' },
    },
    accounts,
    model: 'claude-sonnet-5-5',
  })
  assert.equal(view.accountId, 'acc_ele')
  assert.equal(view.source, 'predicted')
})

test('a reset boundary already in the past marks the percentage stale', () => {
  const stale = account({
    id: 'acc_ele',
    alias: 'ele',
    quotas: { anthropic: { weeklyFraction: 0.4, weeklyResetTime: RESET_PAST, updatedAt: Date.now() } },
  })
  const view = buildSessionView({
    poolData: { ...poolData, activeAccountIds: { anthropic: 'acc_ele' }, resolvedActiveAccountIds: { anthropic: 'acc_ele' } },
    accounts: [stale],
    model: 'claude-sonnet-5-5',
  })
  assert.equal(view.percent, 40)
  assert.equal(view.stale, true)
})
