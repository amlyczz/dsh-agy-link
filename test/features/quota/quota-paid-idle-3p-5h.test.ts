import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildFamilyQuotas } from '../../../src/domain/quota/parse.ts'
import { usageGroupsToFamilies } from '../../../src/host/agy-usage.ts'

const WINDOW_5H = '2026-12-25T05:42:56Z'
const WINDOW_WEEK = '2026-12-27T03:49:59Z'

test('PR #435: paid accounts with a real 5h bucket keep 100% idle 3p-5h while omitting epoch-zero resetTime', () => {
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
      name: 'Claude models',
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
          displayName: 'Claude models',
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
  assert.equal(restFam.anthropic?.weeklyFraction, 0.496)
})

test('PR #435 / #143: free weekly-only accounts without a real 5h bucket still strip epoch-zero 3p-5h', () => {
  const { familyQuotas: restFam } = buildFamilyQuotas({
    summary: {
      groups: [
        {
          displayName: 'Gemini Models',
          description: 'Models within this group: Gemini Neon',
          buckets: [
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.85, resetTime: WINDOW_WEEK },
          ],
        },
        {
          displayName: 'Claude models',
          description: 'Models within this group: Claude Sonnet 5.5',
          buckets: [
            { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 1, resetTime: WINDOW_WEEK },
            { bucketId: '3p-5h', window: '5h', remainingFraction: 1, resetTime: '1970-01-01T00:00:00Z' },
          ],
        },
      ],
    },
    modelsCatalog: {},
    prevQuotas: {},
    now: Date.parse('2026-12-25T00:45:00Z'),
  })
  assert.equal(restFam.anthropic?.remainingFraction, undefined)
  assert.equal(restFam.anthropic?.resetTime, undefined)
  assert.equal(restFam.anthropic?.weeklyFraction, 1)
})
