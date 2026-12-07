import '../helpers/client-render.ts'
import { React, renderToStaticMarkup } from '../helpers/client-render.ts'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { zh } from '../../src/client/locales/zh.ts'
import { AccountsPanel } from '../../src/client/sections/AccountsPanel.ts'
import { defaultPoolData, type AccountPoolData, type ManagedAccount } from '../../src/common/pool-types.ts'
import { defaultConfig } from '../../src/common/types.ts'
import { resetActivePointersInData } from '../../src/domain/accounts/pool-extra-ops.ts'
import { resolveWaterfallRoute, type WaterfallConfigView } from '../../src/domain/accounts/waterfall.ts'
import { AccountPoolManager } from '../../src/host/pool.ts'
import { resolveSessionView } from '../../src/host/session-view.ts'
import { SessionStore } from '../../src/host/sessions.ts'
import type { HostServices } from '../../src/host/services.ts'

const createElement = (React as {
  createElement: (type: unknown, props?: unknown, ...children: unknown[]) => unknown
}).createElement

const tZh = ((key: string, vars?: Record<string, string | number>) => {
  const raw = (zh as Record<string, string>)[key] ?? key
  return vars ? raw.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? '')) : raw
}) as never

function isoFrom(now: number, hours: number): string {
  return new Date(now + hours * 3_600_000).toISOString()
}

function makeThreeAccountPool(dir: string, now: number) {
  const pool = new AccountPoolManager(dir)
  pool.setAccountEnabled('acc_primary', false)
  const dao = pool.createAccountSlot('dao')
  const q98 = pool.createAccountSlot('q98')
  const god = pool.createAccountSlot('god')

  // dao: GPT-OSS resets earliest, Google healthy later
  pool.updateAccountQuotas(dao.id, {
    google: { remainingFraction: 0.9, weeklyFraction: 0.9, resetTime: isoFrom(now, 4), weeklyResetTime: isoFrom(now, 120), updatedAt: now },
    anthropic: { remainingFraction: 0.9, weeklyFraction: 0.9, resetTime: isoFrom(now, 4), weeklyResetTime: isoFrom(now, 120), updatedAt: now },
    openai: { remainingFraction: 0.9, weeklyFraction: 0.9, resetTime: isoFrom(now, 0.5), weeklyResetTime: isoFrom(now, 24), updatedAt: now },
  })
  // q98: Claude resets earliest, Google is exhausted/cooling
  pool.updateAccountQuotas(q98.id, {
    google: { remainingFraction: 0, weeklyFraction: 0.5, resetTime: isoFrom(now, 2), weeklyResetTime: isoFrom(now, 96), updatedAt: now },
    anthropic: { remainingFraction: 0.9, weeklyFraction: 0.9, resetTime: isoFrom(now, 0.5), weeklyResetTime: isoFrom(now, 24), updatedAt: now },
    openai: { remainingFraction: 0.9, weeklyFraction: 0.9, resetTime: isoFrom(now, 4), weeklyResetTime: isoFrom(now, 120), updatedAt: now },
  })
  // god: Google & Claude & GPT-OSS all healthy, later reset than q98/dao
  pool.updateAccountQuotas(god.id, {
    google: { remainingFraction: 0.85, weeklyFraction: 0.85, resetTime: isoFrom(now, 3), weeklyResetTime: isoFrom(now, 144), updatedAt: now },
    anthropic: { remainingFraction: 0.85, weeklyFraction: 0.85, resetTime: isoFrom(now, 3), weeklyResetTime: isoFrom(now, 144), updatedAt: now },
    openai: { remainingFraction: 0.85, weeklyFraction: 0.85, resetTime: isoFrom(now, 3), weeklyResetTime: isoFrom(now, 144), updatedAt: now },
  })
  return { pool, dao, q98, god }
}

function baseWaterfallCfg(over: Partial<WaterfallConfigView> = {}): WaterfallConfigView {
  return {
    authMode: 'google_pool',
    useG1Credits: true,
    poolFallbackOrder: 'credits_then_key',
    poolSelectionPolicy: 'expiry_first',
    ...over,
  }
}

test('Plan A (expiry_first): switching to Claude or GPT-OSS follows active google anchor instead of jumping across accounts', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-plan-a-follow-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const now = Date.now()
  const { pool, god } = makeThreeAccountPool(dir, now)

  // Simulate only Google being pinned/active on god (no anthropic/openai pins yet)
  pool.markAccountActive(god.id, 'google')
  const data = pool.getPoolData()
  assert.equal(data.resolvedActiveAccountIds?.google, god.id)
  assert.equal(data.resolvedActiveAccountIds?.anthropic, god.id, 'unpinned anthropic must follow active google account')
  assert.equal(data.resolvedActiveAccountIds?.openai, god.id, 'unpinned openai must follow active google account')

  // Runtime selection, pure waterfall, and header session view all stay on god
  assert.equal(pool.selectAccount('anthropic', 'claude-opus-4-6')?.id, god.id)
  assert.equal(pool.selectAccount('openai', 'gpt-oss-120b')?.id, god.id)

  const wfClaude = resolveWaterfallRoute({
    cfg: baseWaterfallCfg(),
    poolData: data,
    poolSource: pool,
    family: 'anthropic',
    model: 'claude-opus-4-6',
    now,
  })
  assert.equal(wfClaude.kind === 'selected' && wfClaude.tier !== 'gemini_api_key' && wfClaude.account.id, god.id)

  const store = new SessionStore(join(dir, 'sessions.json'))
  const services = {
    getConfig: () => ({ ...defaultConfig(), defaultModel: 'gemini-4-neon', poolSelectionPolicy: 'expiry_first' }),
    pool,
    store,
    sessionsSvc: () => ({
      get: () => ({ log: [{ type: 'model/selection', data: { provider: 'antigravity', model: 'claude-opus-4-6' } }] }),
    }),
    lastRun: null,
  } as unknown as HostServices
  assert.equal(resolveSessionView(services, 'sess-claude').accountId, god.id)
})

test('Plan A fallback: when active google account is cooling or unsupported for Claude, falls back to q98 by expiry_first', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-plan-a-fallback-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const now = Date.now()
  const { pool, q98, god } = makeThreeAccountPool(dir, now)

  pool.markAccountActive(god.id, 'google')
  pool.recordFailure(god.id, 'anthropic', '429 Rate Limit', isoFrom(now, 1))
  assert.equal(pool.getPoolData().resolvedActiveAccountIds?.anthropic, q98.id, 'cooling Claude on god falls back to q98 by expiry_first')
  assert.equal(pool.selectAccount('anthropic', 'claude-opus-4-6')?.id, q98.id)

  // Free Gemini-only account (has google quota, no anthropic/openai quota) must NOT be followed for Claude
  const freeOnly = pool.createAccountSlot('freeOnly')
  pool.updateAccountQuotas(freeOnly.id, {
    google: { remainingFraction: 1, weeklyFraction: 1, resetTime: isoFrom(now, 1), weeklyResetTime: isoFrom(now, 24), updatedAt: now },
  })
  pool.clearCooldown(god.id, 'anthropic')
  pool.setActiveAccount(freeOnly.id, 'google')
  assert.notEqual(pool.getPoolData().activeAccountIds?.anthropic, freeOnly.id, 'Gemini-only account must not be pinned for anthropic')
  assert.equal(pool.getPoolData().resolvedActiveAccountIds?.anthropic, q98.id, 'anthropic falls back cleanly to earliest-expiring q98')
})

test('Plan A fresh/policy-reset pool: all eligible families converge onto top eligible google account without scattering', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-plan-a-reset-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const now = Date.now()
  const { pool, dao, god } = makeThreeAccountPool(dir, now)
  // Make god expire earliest on google (dao expires earliest on openai, q98 earliest on anthropic)
  pool.updateAccountQuotas(god.id, {
    google: { remainingFraction: 0.9, weeklyFraction: 0.9, resetTime: isoFrom(now, 0.5), weeklyResetTime: isoFrom(now, 12), updatedAt: now },
    anthropic: { remainingFraction: 0.9, weeklyFraction: 0.9, resetTime: isoFrom(now, 5), weeklyResetTime: isoFrom(now, 160), updatedAt: now },
    openai: { remainingFraction: 0.9, weeklyFraction: 0.9, resetTime: isoFrom(now, 5), weeklyResetTime: isoFrom(now, 160), updatedAt: now },
  })

  pool.resetActivePointersForPolicyChange()
  const data = pool.getPoolData()
  assert.equal(data.resolvedActiveAccountIds?.google, god.id)
  assert.equal(data.resolvedActiveAccountIds?.anthropic, god.id)
  assert.equal(data.resolvedActiveAccountIds?.openai, god.id)
  assert.notEqual(data.resolvedActiveAccountIds?.openai, dao.id)
})

test('Plan A all-Google-cooling: switching to Claude still follows active google/lastActiveAccountId when its Claude is healthy', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-plan-a-all-google-cool-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const now = Date.now()
  const { pool, dao, god } = makeThreeAccountPool(dir, now)

  pool.markAccountActive(god.id, 'google')
  for (const id of [dao.id, god.id]) {
    pool.recordFailure(id, 'google', '429 Rate Limit', isoFrom(now, 1))
  }
  const data = pool.getPoolData()
  assert.equal(data.resolvedActiveAccountIds?.google, undefined)
  assert.equal(data.resolvedActiveAccountIds?.anthropic, god.id)
  assert.equal(pool.selectAccount('anthropic', 'claude-opus-4-6')?.id, god.id)
})

test('Plan B account-level pin + per-family override + independent cooldown drift + advanceAccount convergence', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-plan-b-pin-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const now = Date.now()
  const { pool, dao, q98, god } = makeThreeAccountPool(dir, now)

  // Give god eligible dedicated argon too, and put dao's openai into cooldown before pinning dao
  pool.updateAccountQuotas(god.id, {
    argon: { weeklyFraction: 0.9, weeklyResetTime: isoFrom(now, 144), updatedAt: now },
  })
  pool.recordFailure(god.id, 'openai', '429 Rate Limit', isoFrom(now, 1))

  // Account-level pin on god pins eligible google, anthropic, argon while skipping cooling openai
  assert.equal(pool.setActiveAccount(god.id, 'google'), true)
  let data = pool.getPoolData()
  assert.equal(data.activeAccountIds?.google, god.id)
  assert.equal(data.activeAccountIds?.anthropic, god.id)
  assert.equal(data.activeAccountIds?.argon, god.id)
  assert.notEqual(data.activeAccountIds?.openai, god.id, 'cooling openai must not be pinned by account-level switch')
  assert.ok((data.manualPinAtByFamily?.google ?? 0) > 0)
  assert.ok((data.manualPinAtByFamily?.anthropic ?? 0) > 0)

  // Clear god openai cooldown and re-pin god -> openai is now pinned too
  pool.clearCooldown(god.id, 'openai')
  assert.equal(pool.setActiveAccount(god.id, 'google'), true)
  assert.equal(pool.getPoolData().activeAccountIds?.openai, god.id)

  // Explicit per-family pin on dao for anthropic moves ONLY anthropic
  assert.equal(pool.setActiveAccount(dao.id, 'anthropic'), true)
  data = pool.getPoolData()
  assert.equal(data.activeAccountIds?.anthropic, dao.id)
  assert.equal(data.activeAccountIds?.google, god.id)
  assert.equal(data.activeAccountIds?.openai, god.id)

  // advanceAccount convergence: cooling anthropic on dao converges to healthy google anchor god instead of q98
  pool.recordFailure(dao.id, 'anthropic', '429 Rate Limit', isoFrom(now, 1))
  data = pool.getPoolData()
  assert.equal(data.activeAccountIds?.anthropic, god.id, 'advanceAccount converges anthropic onto google anchor god')
  assert.notEqual(data.activeAccountIds?.anthropic, q98.id)

  // Cooling anthropic on god drifts anthropic independently to q98 while google stays on god
  pool.recordFailure(god.id, 'anthropic', '429 Rate Limit', isoFrom(now, 1))
  data = pool.getPoolData()
  assert.equal(data.activeAccountIds?.google, god.id)
  assert.equal(data.activeAccountIds?.anthropic, q98.id)
})

test('Unified manual waterfall (pool_fallback + manual_order) keeps unpinned anthropic on pinned google OAuth account', () => {
  const now = 1_750_000_000_000
  const allQuotas = {
    google: { remainingFraction: 0.8, weeklyFraction: 0.9, resetTime: isoFrom(now, 2), weeklyResetTime: isoFrom(now, 72), updatedAt: now },
    anthropic: { remainingFraction: 0.8, weeklyFraction: 0.9, resetTime: isoFrom(now, 2), weeklyResetTime: isoFrom(now, 72), updatedAt: now },
    openai: { remainingFraction: 0.8, weeklyFraction: 0.9, resetTime: isoFrom(now, 2), weeklyResetTime: isoFrom(now, 72), updatedAt: now },
  }
  const makeAcc = (id: string): ManagedAccount => ({
    id, alias: id, dir: '', enabled: true, createdAt: 1, cooldowns: {}, quotas: allQuotas,
  })
  const a1 = makeAcc('a1')
  const a2 = makeAcc('a2')
  const data: AccountPoolData = {
    ...defaultPoolData(),
    accounts: [a1, a2],
    activeAccountIds: { google: 'a2' },
    manualPinAtByFamily: { google: now + 1000 },
  }
  const keys = { version: 1 as const, keys: [{ id: 'k1', alias: 'k1', apiKey: 'AIzaTest123456', enabled: true, createdAt: 1 }] }
  const cfg = baseWaterfallCfg({
    authMode: 'pool_fallback',
    poolSelectionPolicy: 'manual_order',
    credentialOrder: ['gemini_key:k1', 'a1', 'a2'],
  })

  const claude = resolveWaterfallRoute({ cfg, poolData: data, keyPool: keys, family: 'anthropic', model: 'claude-opus-4-6', now })
  assert.equal(claude.kind, 'selected')
  assert.equal(claude.kind === 'selected' && claude.tier === 'pool_free' && claude.account.id, 'a2')
})

test('AccountsPanel renders no header Active/Next pills or dashed borders and highlights pinned account-wide families', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-panel-follow-pin-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const now = Date.now()
  const { pool, dao, q98, god } = makeThreeAccountPool(dir, now)
  const noop = async () => {}
  const handlers = {
    moveAccount: noop, setActiveAccount: noop, removeAccount: noop, toggleAccountEnabled: noop,
    refreshQuota: noop, warmupAccount: noop, saveProxy: noop, saveAlias: noop, clearCooldown: noop,
  }
  const renderPanel = (expandedModels: Record<string, boolean> = {}) => {
    const poolData = pool.getPoolData()
    return renderToStaticMarkup(createElement(AccountsPanel as never, {
      t: tZh,
      pool: poolData,
      accounts: poolData.accounts,
      loadingAction: null,
      proxyInputs: {},
      setProxyInputs: () => {},
      editingProxyId: null,
      setEditingProxyId: () => {},
      aliasInputs: {},
      setAliasInputs: () => {},
      editingAliasId: null,
      setEditingAliasId: () => {},
      expandedModels,
      toggleExpand: () => {},
      optimisticActiveByFamily: {},
      handlers,
    }))
  }

  // 1. Only google marked active on god -> zero header pills & zero dashed purple borders;
  // only google is pinned (当前使用), while Claude/GPT-OSS follow without card-level candidate clutter
  pool.markAccountActive(god.id, 'google')
  const planAHtml = renderPanel({ [god.id]: true })
  assert.equal(planAHtml.includes('当前:'), false)
  assert.equal(planAHtml.includes('候选:'), false, `expected no stray candidate badges across cards: ${planAHtml}`)
  assert.equal(/1px dashed rgba\(139,\s*92,\s*246/.test(planAHtml), false)
  assert.equal(planAHtml.match(/--agy-shadow-card-primary/g)?.length, 1)
  assert.equal(planAHtml.split('>当前使用<').length - 1, 1)
  assert.equal(planAHtml.split('>预计使用<').length - 1, 2)
  assert.equal(dao.id !== god.id && q98.id !== god.id, true)

  // 2. Plan B: setActiveAccount(god, 'google') -> solid active border only on god & 当前使用 inside Gemini/Claude/GPT-OSS rows
  pool.setActiveAccount(god.id, 'google')
  const planBHtml = renderPanel({ [god.id]: true })
  assert.equal(planBHtml.includes('当前:'), false)
  assert.equal(planBHtml.includes('候选:'), false)
  assert.equal(/1px dashed rgba\(139,\s*92,\s*246/.test(planBHtml), false)
  // Only god's card has the active card border + primary shadow, while all 3 family rows inside god show 当前使用
  assert.equal(planBHtml.match(/--agy-shadow-card-primary/g)?.length, 1)
  assert.equal(planBHtml.split('>当前使用<').length - 1, 3)
})
