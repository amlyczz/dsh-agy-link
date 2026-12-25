import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  parseAgyUsageOutput,
  parseUsageTextTable,
  usageGroupsToFamilies,
  mergeUsageFamilies,
  readAgyUsage,
  type AgyUsageGroup,
} from '../../src/host/agy-usage.ts'
import type { FamilyQuotaInfo, ModelFamily } from '../../src/common/pool-types.ts'

test('parseAgyUsageOutput parses command_result stream-json event', () => {
  const jsonEvent = JSON.stringify({
    event: 'command_result',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            description: 'Gemini 3.7 Flash and Pro models',
            buckets: [
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.85, reset_time: '2026-10-23T20:00:00Z' },
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.95, reset_time: '2026-10-30T00:00:00Z' },
            ],
          },
          {
            name: 'Gemini 4 Argon',
            description: 'For paid Pro plans, Argon quota is separate.',
            buckets: [
              { id: 'gemini-argon-wtu-weekly', window: 'weekly', remaining_fraction: 0.944, reset_time: '2026-10-30T02:42:31Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            description: 'Claude Opus, Sonnet, GPT-OSS',
            buckets: [
              { id: '3p-5h', window: '5h', remaining_fraction: 0.5, reset_time: '2026-10-23T21:00:00Z' },
            ],
          },
        ],
      },
    },
  })

  const groups = parseAgyUsageOutput(jsonEvent)
  assert.ok(groups !== null)
  assert.equal(groups.length, 3)
  assert.equal(groups[0]?.name, 'Gemini Models')
  assert.equal(groups[0]?.buckets.length, 2)
  assert.equal(groups[1]?.name, 'Gemini 4 Argon')
  assert.equal(groups[2]?.name, 'Claude and GPT models')
})

test('parseUsageTextTable parses tabular CLI output fallback', () => {
  const table = [
    'Gemini Models\t5-hour limit\t85%\t2026-10-23T20:00:00Z',
    'Gemini Models\tWeekly limit\t95%\t2026-10-30T00:00:00Z',
    'Gemini 4 Argon\tWeekly limit\t94%\t2026-10-30T02:42:31Z',
    'Claude and GPT models\t5-hour limit\t50%\t2026-10-23T21:00:00Z',
  ].join('\n')

  const groups = parseUsageTextTable(table)
  assert.ok(groups !== null)
  assert.equal(groups.length, 3)
  const gemini = groups.find((g) => g.name === 'Gemini Models')
  assert.ok(gemini)
  assert.equal(gemini.buckets.length, 2)
  assert.equal(gemini.buckets[0]?.remainingFraction, 0.85)
  assert.equal(gemini.buckets[1]?.remainingFraction, 0.95)
})

test('usageGroupsToFamilies correctly routes Argon before Gemini', () => {
  const groups: AgyUsageGroup[] = [
    {
      name: 'Gemini 4 Argon',
      description: 'Gemini Argon quota is separate for Pro users',
      buckets: [
        { id: 'argon-weekly', window: 'weekly', remainingFraction: 0.944, resetTime: '2026-10-30T02:42:31Z' },
        { id: 'argon-5h', window: '5h', remainingFraction: 0.8, resetTime: '2026-10-23T20:00:00Z' },
      ],
    },
    {
      name: 'Gemini Models',
      description: 'Gemini 3.7 Flash and Pro',
      buckets: [
        { id: 'gemini-5h', window: '5h', remainingFraction: 0.75, resetTime: '2026-10-23T19:00:00Z' },
      ],
    },
    {
      name: 'Claude and GPT models',
      description: '3P Models',
      buckets: [
        { id: '3p-5h', window: '5h', remainingFraction: 0.4, resetTime: '2026-10-23T18:30:00Z' },
      ],
    },
  ]

  const families = usageGroupsToFamilies(groups)
  assert.ok(families.google)
  assert.equal(families.google.remainingFraction, 0.75)

  // 3P maps strictly to anthropic (GPT-OSS is retired)
  assert.ok(families.anthropic)
  assert.equal(families.anthropic.remainingFraction, 0.4)
  assert.equal('openai' in families, false)
})

test('mergeUsageFamilies overlays CLI quota on base without losing model breakdown', () => {
  const base: Partial<Record<ModelFamily, FamilyQuotaInfo>> = {
    google: {
      remainingFraction: 0.5,
      resetTime: 'old_reset',
      models: [
        { modelId: 'gemini-3.7-flash', remainingFraction: 0.5 },
      ],
    },
  }

  const cli: Partial<Record<ModelFamily, FamilyQuotaInfo>> = {
    google: {
      remainingFraction: 0.9,
      resetTime: 'new_reset',
      weeklyFraction: 0.99,
    },
  }

  const merged = mergeUsageFamilies(base, cli)
  assert.equal(merged.google?.remainingFraction, 0.9)
  assert.equal(merged.google?.resetTime, 'new_reset')
  assert.equal(merged.google?.weeklyFraction, 0.99)
  assert.equal(merged.google?.models?.length, 1, 'models list preserved')
})

test('readAgyUsage never throws and returns null when binary is missing or fails', async () => {
  const result = await readAgyUsage({
    bin: '/nonexistent/bin/agy-missing',
    env: process.env,
    timeoutMs: 1000,
  })
  assert.equal(result, null)
})

test('a shared Gemini group lands in the google family even if a legacy description names Argon', () => {
  const shared: AgyUsageGroup[] = [{
    name: 'Gemini Models',
    description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Argon, Gemini 4 Hydrogen',
    buckets: [
      { id: 'gemini-weekly', window: 'weekly', remainingFraction: 0.9963 },
      { id: 'gemini-5h', window: '5h', remainingFraction: 0.9853 },
    ],
  } as never]
  const families = usageGroupsToFamilies(shared as never)
  assert.ok(families.google, 'the shared group must land in the google family')
})

test('a Claude-only 3P group does not synthesize a phantom openai bucket after GPT-OSS retirement', () => {
  const claudeOnly: AgyUsageGroup[] = [{
    name: 'Claude and GPT models',
    description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
    buckets: [
      { id: '3p-5h', window: '5h', remainingFraction: 0.98 },
      { id: '3p-weekly', window: 'weekly', remainingFraction: 0.99 },
    ],
  }]
  const families = usageGroupsToFamilies(claudeOnly)
  assert.ok(families.anthropic, 'Claude group must populate anthropic')
  assert.equal(families.anthropic?.weeklyFraction, 0.99)
  assert.equal('openai' in families, false, 'retired openai family must never be synthesized')
})
