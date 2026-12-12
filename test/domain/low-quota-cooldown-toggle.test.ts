import '../helpers/client-render.ts'
import { React, renderToStaticMarkup } from '../helpers/client-render.ts'
import assert from 'node:assert/strict'
import test from 'node:test'

import { resolveConfig } from '../../src/common/config.ts'
import { defaultPoolData, type ManagedAccount } from '../../src/common/pool-types.ts'
import {
  accountHasQuotaBench,
  is5hQuotaBenched,
  isAccountFullyCooling,
  isFamilyCooling,
  isFamilyInCooldown,
  isLowQuotaCooldownEnabled,
  isQuotaBenched,
  isWeeklyQuotaBenched,
  setLowQuotaCooldownEnabled,
} from '../../src/common/quota-bench.ts'
import { freshlyExhaustedFamilies } from '../../src/domain/accounts/quota-exhaustion.ts'
import { explainIneligibility, isAccountEligible } from '../../src/domain/accounts/selection.ts'
import { handleRoutingConfigChange } from '../../src/host/routing-sync.ts'
import { validateConfigValue } from '../../src/transport/http/routes/config.ts'
import { renderRoutingScheduleRows } from '../../src/client/sections/RoutingPolicyRows.ts'
import { en } from '../../src/client/locales/en.ts'
import { zh } from '../../src/client/locales/zh.ts'
import { ptBR } from '../../src/client/locales/ptBR.ts'
import { es } from '../../src/client/locales/es.ts'

const createElement = (React as { createElement: (type: unknown, props?: unknown, ...children: unknown[]) => unknown }).createElement

function lowQuotaAccount(now: number, overrides: Partial<ManagedAccount> = {}): ManagedAccount {
  return {
    id: 'acc-low',
    alias: 'LowQuota',
    dir: '',
    enabled: true,
    createdAt: 1,
    cooldowns: {},
    quotas: {
      google: {
        remainingFraction: 0.05,
        resetTime: new Date(now + 3_600_000).toISOString(),
        weeklyFraction: 0.02,
        weeklyResetTime: new Date(now + 3 * 86_400_000).toISOString(),
        updatedAt: now,
      },
    },
    ...overrides,
  }
}

test('lowQuotaCooldown defaults to true and honors config & env overrides', () => {
  assert.equal(resolveConfig({}, {}).lowQuotaCooldown, true)
  assert.equal(resolveConfig({ lowQuotaCooldown: false }, {}).lowQuotaCooldown, false)
  assert.equal(resolveConfig({ lowQuotaCooldown: true }, { DSH_AGY_LOW_QUOTA_COOLDOWN: '0' }).lowQuotaCooldown, false)
  assert.equal(resolveConfig({ lowQuotaCooldown: false }, { DSH_AGY_LOW_QUOTA_COOLDOWN: '1' }).lowQuotaCooldown, true)
})

test('disabling lowQuotaCooldown suppresses proactive quota benching while keeping real 429 cooldowns active', () => {
  const now = Date.now()
  const acc = lowQuotaAccount(now)
  const real429Acc = lowQuotaAccount(now, {
    id: 'acc-429',
    cooldowns: {
      google: { cooldownUntil: now + 600_000, reason: '429 rate limit', consecutiveFailures: 1 },
    },
  })

  try {
    setLowQuotaCooldownEnabled(true)
    assert.equal(isLowQuotaCooldownEnabled(), true)
    assert.equal(is5hQuotaBenched(acc.quotas.google, undefined, now), true)
    assert.equal(isWeeklyQuotaBenched(acc.quotas.google, undefined, now), true)
    assert.equal(isQuotaBenched(acc, 'google', now), true)
    assert.equal(accountHasQuotaBench(acc, now), true)
    assert.equal(isFamilyCooling(acc, 'google', now), true)
    assert.equal(isAccountFullyCooling(acc, now), true)
    assert.equal(isAccountEligible(acc, 'google', now), false)
    assert.equal(explainIneligibility(acc, 'google', now), 'quota')
    assert.deepEqual(freshlyExhaustedFamilies(acc, acc.quotas, now), ['google'])

    setLowQuotaCooldownEnabled(false)
    assert.equal(isLowQuotaCooldownEnabled(), false)
    assert.equal(is5hQuotaBenched(acc.quotas.google, undefined, now), false)
    assert.equal(isWeeklyQuotaBenched(acc.quotas.google, undefined, now), false)
    assert.equal(isQuotaBenched(acc, 'google', now), false)
    assert.equal(accountHasQuotaBench(acc, now), false)
    assert.equal(isFamilyCooling(acc, 'google', now), false)
    assert.equal(isAccountFullyCooling(acc, now), false)
    assert.equal(isAccountEligible(acc, 'google', now), true)
    assert.equal(explainIneligibility(acc, 'google', now), null)
    assert.deepEqual(freshlyExhaustedFamilies(acc, acc.quotas, now), [])

    // Real 429 cooldowns must still cool down and block selection
    assert.equal(isFamilyInCooldown(real429Acc, 'google', now), true)
    assert.equal(isFamilyCooling(real429Acc, 'google', now), true)
    assert.equal(isAccountFullyCooling(real429Acc, now), true)
    assert.equal(isAccountEligible(real429Acc, 'google', now), false)
    assert.equal(explainIneligibility(real429Acc, 'google', now), 'cooldown')
  } finally {
    setLowQuotaCooldownEnabled(true)
  }
})

test('validateConfigValue and handleRoutingConfigChange handle lowQuotaCooldown cleanly', () => {
  assert.equal(validateConfigValue('lowQuotaCooldown', true), null)
  assert.equal(validateConfigValue('lowQuotaCooldown', false), null)
  assert.match(String(validateConfigValue('lowQuotaCooldown', 'yes')), /boolean/)

  let pickerNotified = 0
  let routingNotified = 0
  let resolvedFlag = true
  const fakeServices = {
    getConfig: () => ({ lowQuotaCooldown: resolvedFlag }),
    notifyPicker: () => { pickerNotified++ },
    routingBus: { notify: () => { routingNotified++ } },
  } as never

  try {
    resolvedFlag = false
    handleRoutingConfigChange(fakeServices, 'lowQuotaCooldown', false)
    assert.equal(isLowQuotaCooldownEnabled(), false)
    assert.equal(pickerNotified, 1)
    assert.equal(routingNotified, 1)

    // Even if raw payload says true, resolved config (e.g. env override) remains authoritative
    resolvedFlag = false
    handleRoutingConfigChange(fakeServices, 'lowQuotaCooldown', true)
    assert.equal(isLowQuotaCooldownEnabled(), false)
    assert.equal(pickerNotified, 2)
    assert.equal(routingNotified, 2)

    resolvedFlag = true
    handleRoutingConfigChange(fakeServices, 'lowQuotaCooldown', true)
    assert.equal(isLowQuotaCooldownEnabled(), true)
    assert.equal(pickerNotified, 3)
    assert.equal(routingNotified, 3)
  } finally {
    setLowQuotaCooldownEnabled(true)
  }
})

test('RoutingPolicyRows renders lowQuotaCooldown toggle and all four locales define its copy', () => {
  for (const dict of [zh, en, ptBR, es] as Array<Record<string, string>>) {
    assert.ok(dict['config.lowQuotaCooldown'], 'missing config.lowQuotaCooldown')
    assert.ok(dict['config.lowQuotaCooldownDesc'], 'missing config.lowQuotaCooldownDesc')
  }
  const tZh = ((key: string) => (zh as Record<string, string>)[key] ?? key) as never
  const html = renderToStaticMarkup(createElement('div', null, ...renderRoutingScheduleRows({
    t: tZh,
    curMode: 'google_pool',
    status: {
      authMode: 'google_pool',
      poolSelectionPolicy: 'expiry_first',
      lowQuotaCooldown: true,
      pool: defaultPoolData(),
    },
    loadingAction: null,
    setCfg: async () => {},
    showToast: () => {},
    onSaveGeminiKey: async () => undefined,
  })))
  assert.ok(html.includes(zh['config.lowQuotaCooldown']))
  assert.ok(html.includes(zh['config.lowQuotaCooldownDesc']))
})
