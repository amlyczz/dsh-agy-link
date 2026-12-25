import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildFamilyQuotas, keepDrainedWindows } from '../../../src/domain/quota/parse.ts'
import { tryRefreshViaCli, type QuotaRefreshDeps } from '../../../src/features/quota/refresh-steps.ts'
import { usageGroupsToFamilies } from '../../../src/host/agy-usage.ts'
import type { ManagedAccount } from '../../../src/common/pool-types.ts'

const WINDOW_5H = '2026-12-25T05:42:56Z'
const WINDOW_WEEK = '2026-12-27T03:49:59Z'

test('keepDrainedWindows accepts mid-window server refill (>= 0.50 jump) on unchanged reset boundary', () => {
  const prev = {
    google: {
      remainingFraction: 0.98,
      resetTime: WINDOW_5H,
      weeklyFraction: 0.0299,
      weeklyResetTime: WINDOW_WEEK,
      updatedAt: 1,
    },
  }
  const incoming = {
    google: {
      remainingFraction: 0.986,
      resetTime: WINDOW_5H,
      weeklyFraction: 0.9942,
      weeklyResetTime: WINDOW_WEEK,
      updatedAt: 2,
    },
  }
  const out = keepDrainedWindows(prev, incoming)
  assert.equal(out.google?.weeklyFraction, 0.9942, 'large mid-window weekly refill must not stay pinned at 2.99%')
  assert.equal(out.google?.remainingFraction, 0.98, 'small 5h upward jitter (+0.006) stays clamped (#327)')
})

test('keepDrainedWindows bypasses monotonic clamp when force is true', () => {
  const prev = {
    google: {
      remainingFraction: 0.7,
      resetTime: WINDOW_5H,
      weeklyFraction: 0.65,
      weeklyResetTime: WINDOW_WEEK,
      updatedAt: 1,
    },
  }
  const incoming = {
    google: {
      remainingFraction: 1,
      resetTime: WINDOW_5H,
      weeklyFraction: 1,
      weeklyResetTime: WINDOW_WEEK,
      updatedAt: 2,
    },
  }
  const out = keepDrainedWindows(prev, incoming, { force: true })
  assert.equal(out.google?.remainingFraction, 1)
  assert.equal(out.google?.weeklyFraction, 1)
})

test('tryRefreshViaCli forwards force to bypass drained-window clamping on manual/banked-reset refresh', async () => {
  let persisted: ManagedAccount['quotas'] | undefined
  const account: ManagedAccount = {
    id: 'acc_primary',
    alias: 'Primary',
    dir: '',
    email: 'user@example.com',
    systemHome: true,
    enabled: true,
    createdAt: 1,
    cooldowns: {},
    quotas: {
      google: {
        remainingFraction: 0.8,
        resetTime: WINDOW_5H,
        weeklyFraction: 0.7,
        weeklyResetTime: WINDOW_WEEK,
        updatedAt: 1,
      },
    },
  }
  const incoming = {
    google: {
      remainingFraction: 1,
      resetTime: WINDOW_5H,
      weeklyFraction: 0.95,
      weeklyResetTime: WINDOW_WEEK,
      description: 'Models within this group: Gemini Neon',
      updatedAt: 2,
    },
  }
  const deps = {
    pool: {
      getAccounts: () => [account],
      updateAccountQuotas: (_id: string, q: ManagedAccount['quotas']) => {
        persisted = q
      },
      clearQuotaFamily: () => {},
      clearCooldown: () => {},
      forgetDedicatedGroup: () => {},
      clearQuotaUnavailable: () => {},
      noteDedicatedGroup: () => {},
    },
    readCliUsageFamilies: async () => incoming,
    lastCliUsageAuthoritative: () => true,
    lastCliUsageGroups: () => [
      {
        name: 'Gemini Models',
        description: 'Models within this group: Gemini Neon',
        buckets: [
          { id: 'gemini-5h', window: '5h', remainingFraction: 1, resetTime: WINDOW_5H },
          { id: 'gemini-weekly', window: 'weekly', remainingFraction: 0.95, resetTime: WINDOW_WEEK },
        ],
      },
    ],
  } as unknown as QuotaRefreshDeps

  await tryRefreshViaCli(deps, account, account.email, true)
  assert.equal(persisted?.google?.remainingFraction, 1)
  assert.equal(persisted?.google?.weeklyFraction, 0.95)
})

test('buildFamilyQuotas fallback accepts large mid-window weekly refill', () => {
  const now = Date.parse('2026-12-25T00:45:00Z')
  const { familyQuotas } = buildFamilyQuotas({
    summary: null,
    modelsCatalog: {
      'gemini-4-neon': {
        displayName: 'Gemini Neon',
        quotaInfo: { remainingFraction: 0.99, resetTime: WINDOW_WEEK },
      },
    },
    prevQuotas: {
      google: { weeklyFraction: 0.03, weeklyResetTime: WINDOW_WEEK, updatedAt: now - 60_000 },
    },
    now,
  })
  assert.equal(familyQuotas.google?.weeklyFraction, 0.99)
})

test('paid accounts with a real 5h bucket keep 100% idle 3p-5h while omitting epoch-zero resetTime', () => {
  const groups = [
    {
      name: 'Gemini Models',
      description: 'Models within this group: Gemini Neon, Gemini Carbon',
      buckets: [
        { id: 'gemini-weekly', window: 'weekly', remainingFraction: 0.994, resetTime: WINDOW_WEEK },
        { id: 'gemini-5h', window: '5h', remainingFraction: 0.986, resetTime: WINDOW_5H },
      ],
    },
    {
      name: 'Claude and GPT models',
      description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
      buckets: [
        { id: '3p-weekly', window: 'weekly', remainingFraction: 0.496, resetTime: '2026-12-31T03:31:31Z' },
        { id: '3p-5h', window: '5h', remainingFraction: 1, resetTime: '1970-01-01T00:00:00Z' },
      ],
    },
  ]
  const cliFam = usageGroupsToFamilies(groups)
  assert.equal(cliFam.anthropic?.remainingFraction, 1)
  assert.equal(cliFam.anthropic?.resetTime, undefined)
  assert.equal(cliFam.anthropic?.weeklyFraction, 0.496)

  const { familyQuotas: restFam } = buildFamilyQuotas({
    summary: {
      groups: [
        {
          displayName: 'Gemini Models',
          description: 'Models within this group: Gemini Neon',
          buckets: [
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.994, resetTime: WINDOW_WEEK },
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.986, resetTime: WINDOW_5H },
          ],
        },
        {
          displayName: 'Claude and GPT models',
          description: 'Models within this group: Claude Opus 5.5',
          buckets: [
            { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0.496, resetTime: '2026-12-31T03:31:31Z' },
            { bucketId: '3p-5h', window: '5h', remainingFraction: 1, resetTime: '1970-01-01T00:00:00Z' },
          ],
        },
      ],
    },
    modelsCatalog: {},
    prevQuotas: {},
    now: Date.parse('2026-12-25T00:45:00Z'),
  })
  assert.equal(restFam.anthropic?.remainingFraction, 1)
  assert.equal(restFam.anthropic?.resetTime, undefined)
})
