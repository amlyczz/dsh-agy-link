// Regression tests ensuring warmup honors per-account discovered catalogs and
// ignores legacy retired-family (`openai:parked`, `argon:parked`) history keys.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultConfig, type PluginConfig } from '../../../src/common/types.ts'
import type { ManagedAccount } from '../../../src/common/pool-types.ts'
import type { AccountPoolManager } from '../../../src/host/pool.ts'
import type { QuotaService } from '../../../src/host/quota.ts'
import {
  pickWarmupModelForFamily,
  WarmupHistoryStore,
  WarmupService,
} from '../../../src/host/warmup.ts'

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

test('WarmupService honors per-account discovered catalog: skips unsupported families and ignores stale retired-family history keys', async () => {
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
      },
    })
    const geminiOnlyAcc = makeAccount('free-1', {
      email: 'free@example.com',
      quotas: {
        google: { remainingFraction: 1, weeklyFraction: 1, weeklyResetTime: dueReset, updatedAt: now },
        anthropic: { remainingFraction: 1, weeklyFraction: 1, weeklyResetTime: dueReset, updatedAt: now - 86_400_000 },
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
    // Historical leftover from before GPT-OSS removal: retired openai:parked keys must never surface as failed.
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
      () => ({ ...defaultConfig(), autoWarmup: true, warmupModels: ['gemini-4-hydrogen', 'claude-sonnet-5-5'] }) as PluginConfig,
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

    const beforePro = svc.status().accountStates?.['pro-1']
    assert.equal(beforePro?.lastStatus, 'ok')
    assert.equal(beforePro?.unactivatedWindows?.some((w) => w.startsWith('openai:')), false)

    const beforeFree = svc.status().accountStates?.['free-1']
    assert.deepEqual(beforeFree?.unactivatedWindows, ['google:5h', 'google:weekly'])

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
