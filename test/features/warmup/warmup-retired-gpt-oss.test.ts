// Regression tests for retired GPT-OSS warmup failures ("Model is retired upstream: gpt-oss-120b-medium").
//
// Upstream retired gpt-oss-120b-medium while keeping the legacy 3P group title
// ("Claude and GPT models") with a Claude-only member list ("Models within this
// group: Claude Opus 5.5, Claude Sonnet 5.5"). Warmup must neither synthesize a
// phantom openai bucket, double-probe the shared 3P bucket, probe families
// absent from the account's discovered catalog, nor keep surfacing stale
// openai:parked failures in accountStates.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultConfig, type PluginConfig } from '../../../src/common/types.ts'
import type { ManagedAccount, ModelFamily } from '../../../src/common/pool-types.ts'
import type { AccountPoolManager } from '../../../src/host/pool.ts'
import type { QuotaService } from '../../../src/host/quota.ts'
import {
  pickWarmupModelForFamily,
  planWarmupTargets,
  WarmupHistoryStore,
  WarmupService,
} from '../../../src/host/warmup.ts'
import { refreshAccountQuotaPipeline, type QuotaRefreshDeps } from '../../../src/features/quota/refresh.ts'

const OK_PROBE = {
  code: 0,
  stdout: JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'hi', usage: { total_tokens: 10 } } }) + '\n',
  stderr: '',
  durationMs: 8,
}

function makeAccount(id: string, overrides: Partial<ManagedAccount> = {}): ManagedAccount {
  return {
    id,
    alias: id,
    email: `${id}@example.com`,
    enabled: true,
    dir: '',
    systemHome: true,
    createdAt: 0,
    cooldowns: {},
    quotas: {},
    ...overrides,
  }
}

test('planWarmupTargets skips mirrored openai when 3P description lists only Claude (even without a catalog)', () => {
  const now = Date.parse('2026-12-04T19:00:00Z')
  const dueReset = new Date(now + 7 * 24 * 3600_000).toISOString()
  const desc = 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5'
  const acc = makeAccount('pro-claude-only', {
    quotas: {
      google: { remainingFraction: 1, weeklyFraction: 1, weeklyResetTime: dueReset, updatedAt: now },
      anthropic: { remainingFraction: 1, weeklyFraction: 1, weeklyResetTime: dueReset, description: desc, updatedAt: now },
      openai: { remainingFraction: 1, weeklyFraction: 1, weeklyResetTime: dueReset, description: desc, updatedAt: now },
    },
  })

  for (const opts of [
    { force: false, ignoreFailureBackoff: false },
    { force: false, ignoreFailureBackoff: true },
    { force: true, ignoreFailureBackoff: true },
  ]) {
    const plan = planWarmupTargets({
      account: acc,
      force: opts.force,
      ignoreFailureBackoff: opts.ignoreFailureBackoff,
      configuredModels: ['gemini-4-hydrogen', 'claude-sonnet-5-5'],
      windows: 'weekly',
      now,
      isCoolingDown: () => false,
    })
    assert.equal(plan.kind, 'targets')
    if (plan.kind === 'targets') {
      assert.deepEqual(
        plan.targets.map((t) => [t.family, t.model]),
        [['google', 'gemini-4-hydrogen'], ['anthropic', 'claude-sonnet-5-5']],
      )
    }
  }
})

test('planWarmupTargets deduplicates shared 3P openai when legacy description still lists both Claude and GPT-OSS', () => {
  const now = Date.parse('2026-12-04T19:00:00Z')
  const dueReset = new Date(now + 7 * 24 * 3600_000).toISOString()
  const legacyDesc = 'Models within this group: Claude Sonnet 4.6, Claude Opus 4.6, GPT-OSS 120B'
  const acc = makeAccount('legacy-3p', {
    quotas: {
      anthropic: { remainingFraction: 1, weeklyFraction: 1, weeklyResetTime: dueReset, description: legacyDesc, updatedAt: now },
      openai: { remainingFraction: 1, weeklyFraction: 1, weeklyResetTime: dueReset, description: legacyDesc, updatedAt: now },
    },
  })

  const plan = planWarmupTargets({
    account: acc,
    force: false,
    configuredModels: ['gemini-4-hydrogen', 'claude-sonnet-5-5'],
    windows: 'weekly',
    now,
    isCoolingDown: () => false,
  })
  assert.equal(plan.kind, 'targets')
  if (plan.kind === 'targets') {
    assert.deepEqual(plan.targets.map((t) => t.family), ['anthropic'])
  }
})

test('WarmupService honors per-account discovered catalog: skips unsupported families and suppresses stale openai:parked failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'warmup-retired-gpt-'))
  const now = Date.now()
  const dueReset = new Date(now + 7 * 24 * 3600_000).toISOString()
  try {
    const proAcc = makeAccount('pro-1', {
      email: 'pro@example.com',
      quotas: {
        google: { remainingFraction: 1, weeklyFraction: 1, weeklyResetTime: dueReset, updatedAt: now },
        anthropic: {
          remainingFraction: 1,
          weeklyFraction: 1,
          weeklyResetTime: dueReset,
          description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
          updatedAt: now,
        },
        openai: {
          remainingFraction: 1,
          weeklyFraction: 1,
          weeklyResetTime: dueReset,
          description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
          updatedAt: now,
        },
      },
    })
    const geminiOnlyAcc = makeAccount('free-1', {
      email: 'free@example.com',
      quotas: {
        google: { remainingFraction: 1, weeklyFraction: 1, weeklyResetTime: dueReset, updatedAt: now },
        anthropic: { remainingFraction: 1, weeklyFraction: 1, weeklyResetTime: dueReset, updatedAt: now - 86_400_000 },
        openai: { remainingFraction: 1, weeklyFraction: 1, weeklyResetTime: dueReset, updatedAt: now - 86_400_000 },
      },
    })

    const catalogs: Record<string, { source: 'discovered'; models: Array<{ id: string }> }> = {
      'pro-1': {
        source: 'discovered',
        models: [
          { id: 'gemini-4-neon' },
          { id: 'gemini-4-hydrogen' },
          { id: 'claude-opus-5-5' },
          { id: 'claude-sonnet-5-5' },
        ],
      },
      'free-1': {
        source: 'discovered',
        models: [{ id: 'gemini-4-hydrogen' }],
      },
    }

    const history = new WarmupHistoryStore(join(dir, 'history.json'))
    // Historical leftover from before the fix: anthropic succeeded at the same timestamp openai parked.
    history.record('pro@example.com:anthropic:weekly', now - 60_000)
    history.record('pro@example.com:openai:parked', now - 60_000)
    history.record('pro@example.com:openai:parked:gpt-oss-120b-medium', now - 60_000)

    const probed: Array<{ accountId: string; model: string }> = []
    const pool = {
      dir,
      getAccounts: () => [proAcc, geminiOnlyAcc],
      getAccount: (id: string) => [proAcc, geminiOnlyAcc].find((a) => a.id === id),
      catalogForAccount: (id: string) => catalogs[id],
      markAuthRequired: () => undefined,
      recordSuccess: () => undefined,
      recordModelSuccess: () => undefined,
    }

    const svc = new WarmupService(
      pool as unknown as AccountPoolManager,
      {} as QuotaService,
      () => '',
      () => '1.5.20',
      () => ({ ...defaultConfig(), autoWarmup: true, warmupModels: ['gemini-4-hydrogen', 'claude-sonnet-5-5', 'gpt-oss-120b-medium'] }) as PluginConfig,
      () => undefined,
      history,
      {
        bin: () => '/fake/agy',
        sleep: async () => undefined,
        runCliProbe: async (acc, model) => {
          probed.push({ accountId: acc.id, model })
          return OK_PROBE
        },
      },
    )

    // Before running: pro-1 should NOT be marked failed or unactivated for retired openai.
    const beforePro = svc.status().accountStates?.['pro-1']
    assert.equal(beforePro?.lastStatus, 'ok')
    assert.equal(beforePro?.unactivatedWindows?.some((w) => w.startsWith('openai:')), false)

    // Free Gemini-only account must NOT flag stale anthropic/openai windows as unactivated.
    const beforeFree = svc.status().accountStates?.['free-1']
    assert.deepEqual(beforeFree?.unactivatedWindows, ['google:5h', 'google:weekly'])

    // Running manual warmup across the pool never probes gpt-oss-120b-medium or unavailable Claude on free-1.
    const results = await svc.warmupAllAccounts({ force: false, ignoreFailureBackoff: true, now })
    assert.equal(results.every((r) => r.success || r.skipped), true)
    assert.deepEqual(probed, [
      { accountId: 'pro-1', model: 'gemini-4-hydrogen' },
      { accountId: 'pro-1', model: 'claude-sonnet-5-5' },
      { accountId: 'free-1', model: 'gemini-4-hydrogen' },
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pickWarmupModelForFamily prefers live discovered catalog models over retired warmupModels entries', () => {
  const proCatalog = [{ id: 'gemini-4-hydrogen' }, { id: 'claude-opus-5-5' }, { id: 'claude-sonnet-5-5' }]
  const freeCatalog = [{ id: 'gemini-4-hydrogen' }]

  assert.equal(
    pickWarmupModelForFamily('anthropic', ['claude-sonnet-4-6'], undefined, proCatalog),
    'claude-sonnet-5-5',
  )
  assert.equal(
    pickWarmupModelForFamily('anthropic', ['claude-opus-5-5'], undefined, proCatalog),
    'claude-opus-5-5',
  )
  assert.equal(
    pickWarmupModelForFamily('google', ['gemini-4-carbon'], undefined, freeCatalog),
    'gemini-4-hydrogen',
  )
})

test('an account with an independent openai bucket and live catalog entry still warms openai', () => {
  const now = Date.parse('2026-12-04T19:00:00Z')
  const dueReset = new Date(now + 7 * 24 * 3600_000).toISOString()
  const acc = makeAccount('openai-live', {
    quotas: {
      openai: { remainingFraction: 1, weeklyFraction: 1, weeklyResetTime: dueReset, updatedAt: now },
    },
  })
  const plan = planWarmupTargets({
    account: acc,
    force: false,
    configuredModels: ['gemini-4-hydrogen', 'claude-sonnet-5-5'],
    catalogModels: [{ id: 'gemini-4-hydrogen' }, { id: 'gpt-oss-120b-medium' }],
    windows: 'weekly',
    now,
    isCoolingDown: () => false,
  })
  assert.equal(plan.kind, 'targets')
  if (plan.kind === 'targets') {
    assert.deepEqual(plan.targets.map((t) => [t.family, t.model]), [['openai', 'gpt-oss-120b-medium']])
  }
})

test('refreshAccountQuotaPipeline clears stale persisted openai quota when authoritative CLI /usage omits openai', async () => {
  const now = Date.parse('2026-12-04T19:00:00Z')
  const cleared: Array<{ id: string; family: ModelFamily }> = []
  const account = makeAccount('acc-stale-openai', {
    quotas: {
      google: { weeklyFraction: 0.8, updatedAt: now - 60_000 },
      anthropic: { weeklyFraction: 0.9, updatedAt: now - 60_000 },
      openai: {
        weeklyFraction: 0.9,
        description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
        updatedAt: now - 60_000,
      },
    },
  })

  const deps: QuotaRefreshDeps = {
    pool: {
      dir: tmpdir(),
      getAccounts: () => [account],
      markAuthRequired: () => undefined,
      clearAuthRequired: () => undefined,
      noteDedicatedGroup: () => undefined,
      forgetDedicatedGroup: () => undefined,
      clearQuotaFamily: (id, family) => {
        cleared.push({ id, family })
        if (account.quotas) delete account.quotas[family]
      },
      clearCooldown: () => undefined,
      hasDedicatedGroup: () => false,
      resetAccountIdentity: () => undefined,
      updateAccountQuotas: () => undefined,
      noteQuotaUnavailable: () => undefined,
      clearQuotaUnavailable: () => undefined,
    },
    shouldUseCli: () => true,
    readCliUsageFamilies: async () => ({
      google: { weeklyFraction: 0.8, updatedAt: now, description: 'Gemini Models' },
      anthropic: {
        weeklyFraction: 0.9,
        description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
        updatedAt: now,
      },
    }),
    lastCliUsageGroups: () => [
      { displayName: 'Gemini Models', buckets: [{ bucketId: 'g-5h', window: '5h', remainingFraction: 0.8, resetTime: '2026-12-05T00:00:00Z' }] },
      { displayName: 'Claude and GPT models', buckets: [{ bucketId: 'c-5h', window: '5h', remainingFraction: 0.9, resetTime: '2026-12-05T00:00:00Z' }] },
    ],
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
    writePrimaryCredential: () => false,
    credentialFingerprint: () => null,
  }

  await refreshAccountQuotaPipeline(deps, account, true)
  assert.equal(cleared.some((c) => c.id === account.id && c.family === 'openai'), true)
  assert.equal(account.quotas?.openai, undefined)
})
