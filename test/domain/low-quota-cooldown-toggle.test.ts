import '../helpers/client-render.ts'
import { React, renderToStaticMarkup } from '../helpers/client-render.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveConfig } from '../../src/common/config.ts'
import { type ManagedAccount } from '../../src/common/pool-types.ts'
import {
  accountHasQuotaBench,
  is5hQuotaBenched,
  isAccountFullyCooling,
  isFamilyCooling,
  isFamilyInCooldown,
  isQuotaBenched,
  isWeeklyQuotaBenched,
} from '../../src/common/quota-bench.ts'
import { freshlyExhaustedFamilies } from '../../src/domain/accounts/quota-exhaustion.ts'
import { explainIneligibility, isAccountEligible } from '../../src/domain/accounts/selection.ts'
import { validateConfigValue } from '../../src/transport/http/routes/config.ts'
import { renderRoutingScheduleRows } from '../../src/client/sections/RoutingPolicyRows.ts'
import { resolveConsoleHealth } from '../../src/client/health.ts'
import { buildSessionView } from '../../src/common/session-view.ts'
import { en } from '../../src/client/locales/en.ts'
import { zh } from '../../src/client/locales/zh.ts'
import { ptBR } from '../../src/client/locales/ptBR.ts'
import { es } from '../../src/client/locales/es.ts'
import { createImageAdapter } from '../../src/cli/image.ts'
import { ModelCatalog } from '../../src/host/models.ts'
import { AccountPoolManager } from '../../src/host/pool.ts'
import { defaultConfig } from '../../src/common/types.ts'
import { sandboxEnv } from '../helpers/sandbox-env.ts'

const createElement = (React as { createElement: (type: unknown, props?: unknown, ...children: unknown[]) => unknown }).createElement

function lowQuotaAccount(now: number, overrides: Partial<ManagedAccount> = {}): ManagedAccount {
  return {
    id: 'acc-low', alias: 'LowQuota', dir: '', enabled: true, createdAt: 1, cooldowns: {},
    quotas: { google: {
      remainingFraction: 0.05,
      resetTime: new Date(now + 3_600_000).toISOString(),
      weeklyFraction: 0.02,
      weeklyResetTime: new Date(now + 3 * 86_400_000).toISOString(),
      updatedAt: now,
    } },
    ...overrides,
  }
}

test('lowQuotaCooldown defaults to false and honors isolated config & env overrides', () => {
  assert.equal(defaultConfig().lowQuotaCooldown, false)
  assert.equal(resolveConfig({}, {}, {}).lowQuotaCooldown, false)
  assert.equal(resolveConfig({ lowQuotaCooldown: true }, {}, {}).lowQuotaCooldown, true)
  assert.equal(resolveConfig({ lowQuotaCooldown: true }, { DSH_AGY_LOW_QUOTA_COOLDOWN: '0' }, {}).lowQuotaCooldown, false)
  assert.equal(resolveConfig({ lowQuotaCooldown: false }, { DSH_AGY_LOW_QUOTA_COOLDOWN: '1' }, {}).lowQuotaCooldown, true)
})

test('explicit policy disables proactive 5h/weekly/model benches while preserving real 429 cooldowns', () => {
  const now = Date.now()
  const acc = lowQuotaAccount(now)
  const real429Acc = lowQuotaAccount(now, {
    id: 'acc-429', cooldowns: { google: { cooldownUntil: now + 600_000, reason: '429 rate limit', consecutiveFailures: 1 } },
  })

  assert.equal(is5hQuotaBenched(acc.quotas.google, undefined, now, true), true)
  assert.equal(isWeeklyQuotaBenched(acc.quotas.google, undefined, now, true), true)
  assert.equal(isQuotaBenched(acc, 'google', now, undefined, true), true)
  assert.equal(accountHasQuotaBench(acc, now, true), true)
  assert.equal(isFamilyCooling(acc, 'google', now, true), true)
  assert.equal(isAccountFullyCooling(acc, now, true), true)
  assert.equal(isAccountEligible(acc, 'google', now, undefined, undefined, true), false)
  assert.equal(explainIneligibility(acc, 'google', now, undefined, undefined, true), 'quota')
  assert.deepEqual(freshlyExhaustedFamilies(acc, acc.quotas, now, true), ['google'])

  assert.equal(is5hQuotaBenched(acc.quotas.google, undefined, now, false), false)
  assert.equal(isWeeklyQuotaBenched(acc.quotas.google, undefined, now, false), false)
  assert.equal(isQuotaBenched(acc, 'google', now, undefined, false), false)
  assert.equal(accountHasQuotaBench(acc, now, false), false)
  assert.equal(isFamilyCooling(acc, 'google', now, false), false)
  assert.equal(isAccountFullyCooling(acc, now, false), false)
  assert.equal(isAccountEligible(acc, 'google', now, undefined, undefined, false), true)
  assert.equal(explainIneligibility(acc, 'google', now, undefined, undefined, false), null)
  assert.deepEqual(freshlyExhaustedFamilies(acc, acc.quotas, now, false), [])

  assert.equal(isFamilyInCooldown(real429Acc, 'google', now), true)
  assert.equal(isFamilyCooling(real429Acc, 'google', now, false), true)
  assert.equal(isAccountFullyCooling(real429Acc, now, false), true)
  assert.equal(isAccountEligible(real429Acc, 'google', now, undefined, undefined, false), false)
  const model429 = lowQuotaAccount(now, { id: 'model-429', modelCooldowns: {
    'gemini-3-1-flash-image': { cooldownUntil: now + 600_000, reason: '429', consecutiveFailures: 1 },
  } })
  assert.equal(isAccountEligible(model429, 'google', now, undefined, 'gemini-3.1-flash-image', false), false)
})

test('two pool instances retain independent low-quota policy getters', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-low-quota-policy-'))
  const a = new AccountPoolManager(join(root, 'a'))
  const b = new AccountPoolManager(join(root, 'b'))
  const account = lowQuotaAccount(Date.now())
  try {
    let flagA = false
    let flagB = true
    a.setLowQuotaCooldownGetter(() => flagA)
    b.setLowQuotaCooldownGetter(() => flagB)
    assert.equal(a.isLowQuotaCooldownEnabled(), false)
    assert.equal(b.isLowQuotaCooldownEnabled(), true)
    assert.equal(a.isAccountEligible(account, 'google'), true)
    assert.equal(b.isAccountEligible(account, 'google'), false)
    assert.equal(a.isAccountEligibleForModel(account, 'google', 'gemini-3.1-flash-image'), true)
    assert.equal(b.isAccountEligibleForModel(account, 'google', 'gemini-3.1-flash-image'), false)
    assert.deepEqual(freshlyExhaustedFamilies(account, account.quotas, Date.now(), a.isLowQuotaCooldownEnabled()), [])
    assert.deepEqual(freshlyExhaustedFamilies(account, account.quotas, Date.now(), b.isLowQuotaCooldownEnabled()), ['google'])
    flagA = true
    flagB = false
    assert.equal(a.isAccountEligible(account, 'google'), false, 'a observes its own changed config getter')
    assert.equal(b.isAccountEligible(account, 'google'), true, 'b observes its independent config getter')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('image CLI adapter uses its resolved config instead of another host policy', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-image-low-quota-'))
  const cfg = { ...defaultConfig(), lowQuotaCooldown: false }
  const catalog = new ModelCatalog(async () => { throw new Error('discovery disabled') }, cfg.fallbackModels, 300_000)
  const pool = new AccountPoolManager(join(root, 'pool'))
  const restoreEnv = sandboxEnv(root)
  try {
    createImageAdapter(cfg, undefined, catalog, pool)
    const account = lowQuotaAccount(Date.now())
    assert.equal(pool.isLowQuotaCooldownEnabled(), false)
    assert.equal(pool.isAccountEligible(account, 'google'), true)
    assert.deepEqual(freshlyExhaustedFamilies(account, account.quotas, Date.now(), pool.isLowQuotaCooldownEnabled()), [])
  } finally {
    restoreEnv()
    rmSync(root, { recursive: true, force: true })
  }
})

test('lowQuotaCooldown validates as boolean and UI copy exists in all locales', () => {
  assert.equal(validateConfigValue('lowQuotaCooldown', true), null)
  assert.equal(validateConfigValue('lowQuotaCooldown', false), null)
  assert.match(String(validateConfigValue('lowQuotaCooldown', 'yes')), /boolean/)
  for (const dict of [zh, en, ptBR, es] as Array<Record<string, string>>) {
    assert.ok(dict['config.lowQuotaCooldown'])
    assert.ok(dict['config.lowQuotaCooldownDesc'])
  }
  const tZh = ((key: string) => (zh as Record<string, string>)[key] ?? key) as never
  const html = renderToStaticMarkup(createElement('div', null, ...renderRoutingScheduleRows({
    t: tZh, curMode: 'google_pool', status: { authMode: 'google_pool', poolSelectionPolicy: 'expiry_first', lowQuotaCooldown: true },
    loadingAction: null, setCfg: async () => {}, showToast: () => {}, onSaveGeminiKey: async () => undefined,
  })))
  assert.ok(html.includes(zh['config.lowQuotaCooldown']))
  assert.ok(html.includes(zh['config.lowQuotaCooldownDesc']))
})

test('omitted lowQuotaCooldown defaults to false in session view and console health', () => {
  const now = Date.now()
  const acc = lowQuotaAccount(now)
  const poolData = {
    version: 1 as const,
    mode: 'sequential' as const,
    defaultCooldownMs: 900_000,
    maxCooldownMs: 3_600_000,
    accounts: [acc],
    activeAccountIds: { google: acc.id },
    primaryAccountId: acc.id,
  }
  const viewDefault = buildSessionView({ poolData, accounts: [acc], model: 'gemini-helium', stickyAccountId: acc.id, now })
  assert.equal(viewDefault.cooling, false)
  const viewOptIn = buildSessionView({ poolData, accounts: [acc], model: 'gemini-helium', stickyAccountId: acc.id, now, lowQuotaCooldown: true })
  assert.equal(viewOptIn.cooling, true)
  const healthDefault = resolveConsoleHealth({ authMode: 'google_pool', pool: poolData }, now)
  assert.equal(healthDefault.state, 'ready')
  const healthOptIn = resolveConsoleHealth({ authMode: 'google_pool', pool: poolData, lowQuotaCooldown: true }, now)
  assert.equal(healthOptIn.state, 'warn')
})
