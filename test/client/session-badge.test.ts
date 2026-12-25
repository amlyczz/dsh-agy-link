// Header badge rendering rules (issue: the badge contradicted the composer and
// the console for an Argon session, reported 2026-11-23).
//
// The badge may only claim what the session view resolved. Without a view it
// must stay silent about the account rather than borrow another family's pin.
import '../helpers/client-render.ts'
import { React, renderToStaticMarkup } from '../helpers/client-render.ts'

import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

import { buildSessionView } from '../../src/common/session-view.ts'
import type { AccountPoolData, ManagedAccount } from '../../src/common/pool-types.ts'
import { resolveBadgeReadout } from '../../src/client/sections/SessionStatus.ts'
import { createSessionStatus } from '../../src/client/sections/SessionStatus.ts'
import { disposeStatusPolling, publishStatusSnapshot } from '../../src/client/status.ts'
import { agyModalStore, modalHostManager } from '../../src/client/ui/Modal.ts'

const RESET = new Date(Date.now() + 6 * 86_400_000).toISOString()

function account(over: Partial<ManagedAccount> & { id: string }): ManagedAccount {
  return { alias: over.id, dir: '', enabled: true, createdAt: 1, cooldowns: {}, ...over } as ManagedAccount
}

const dao = account({
  id: 'acc_dao',
  alias: 'dao',
  email: 'dao@example.com',
  quotas: { google: { remainingFraction: 0.98, weeklyFraction: 0.56, resetTime: RESET, updatedAt: Date.now() } },
})
const ele = account({
  id: 'acc_ele',
  alias: 'ele',
  email: 'ele@example.com',
  quotas: { anthropic: { weeklyFraction: 0.58, weeklyResetTime: RESET, updatedAt: Date.now() } },
})

const pool: AccountPoolData = {
  version: 1,
  mode: 'sequential',
  defaultCooldownMs: 900_000,
  maxCooldownMs: 3_600_000,
  activeAccountIds: { google: 'acc_dao', anthropic: 'acc_ele' },
  resolvedActiveAccountIds: { google: 'acc_dao', anthropic: 'acc_ele' },
  lastActiveAccountId: 'acc_dao',
  accounts: [dao, ele],
}

const claudeView = buildSessionView({ poolData: pool, accounts: [dao, ele], model: 'claude-sonnet-5-5' })

test('a session view wins: the badge shows the Claude account and number', () => {
  const readout = resolveBadgeReadout({
    pool,
    accounts: pool.accounts,
    view: claudeView,
    sessionScoped: true,
    now: Date.now(),
  })
  assert.equal(readout.accountId, 'acc_ele')
  assert.equal(readout.percent, 58)
  assert.equal(readout.window, 'weekly')
  assert.equal(readout.source, 'session')
})

test('a session with no answer yet claims nothing instead of showing google', () => {
  const readout = resolveBadgeReadout({
    pool,
    accounts: pool.accounts,
    view: null,
    sessionScoped: true,
    now: Date.now(),
  })
  assert.equal(readout.accountId, null)
  assert.equal(readout.percent, null)
  assert.equal(readout.source, 'none')
})

test('without a session context the historical google readout is preserved', () => {
  const readout = resolveBadgeReadout({
    pool,
    accounts: pool.accounts,
    view: null,
    sessionScoped: false,
    now: Date.now(),
  })
  assert.equal(readout.accountId, 'acc_dao')
  assert.equal(readout.percent, 98)
  assert.equal(readout.family, 'google')
  assert.equal(readout.source, 'legacy')
})

const locale = { subscribe: () => () => {}, bind: () => (key: string) => key }

const createElement = (React as {
  createElement: (type: unknown, props?: unknown, ...children: unknown[]) => unknown
}).createElement

function renderBadge(props?: { sessionId?: string }): string {
  const Badge = createSessionStatus(locale as never, () => null)
  return renderToStaticMarkup(createElement(Badge, props as never))
}

test('the rendered badge no longer announces another family\'s account for a session', () => {
  const prevOpen = agyModalStore.open
  const prevActive = modalHostManager.activeId
  try {
    modalHostManager.activeId = null
    agyModalStore.setOpen(false)
    publishStatusSnapshot({ pool } as never)
    const scoped = renderBadge({ sessionId: 'session-1' })
    assert.equal(/AGY · dao/.test(scoped), false, 'an unresolved session must not print the google account')
    assert.match(scoped, /AGY \(2\)/, 'it falls back to the account count only')
    assert.equal(/98%/.test(scoped), false, 'and prints no percentage it cannot attribute')

    const unscoped = renderBadge()
    assert.match(unscoped, /AGY · dao/, 'the session-less preview still reads the google pointer')
    assert.match(unscoped, /98%/)
  } finally {
    agyModalStore.setOpen(prevOpen)
    modalHostManager.activeId = prevActive
    publishStatusSnapshot({ showHeaderBadge: true } as never)
    disposeStatusPolling()
  }
})

test('a stale session readout renders a refresh icon instead of a misleading bare 0% next to a green dot', async () => {
  const nodeRequire = createRequire(import.meta.url)
  const { JSDOM } = nodeRequire('jsdom') as { JSDOM: new (html?: string, options?: Record<string, unknown>) => any }
  const ReactDOMClient = nodeRequire('react-dom/client') as any
  const testUtils = nodeRequire('react-dom/test-utils') as any
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true, url: 'http://127.0.0.1:53305/' })
  const saved: Array<[string, PropertyDescriptor | undefined]> = []
  const setG = (k: string, v: unknown) => {
    saved.push([k, Object.getOwnPropertyDescriptor(globalThis, k)])
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true })
  }
  const prevOpen = agyModalStore.open
  const prevActive = modalHostManager.activeId
  let root: any
  try {
    setG('window', dom.window)
    setG('document', dom.window.document)
    setG('HTMLElement', dom.window.HTMLElement)
    setG('Node', dom.window.Node)
    setG('IS_REACT_ACT_ENVIRONMENT', true)
    const staleAcc = account({
      id: 'acc_q98',
      alias: 'q98',
      quotas: { google: { remainingFraction: 0, resetTime: new Date(Date.now() - 120_000).toISOString(), updatedAt: Date.now() - 180_000 } },
    })
    const stalePool: AccountPoolData = { ...pool, activeAccountIds: { google: 'acc_q98' }, resolvedActiveAccountIds: { google: 'acc_q98' }, accounts: [staleAcc] }
    const staleView = buildSessionView({ poolData: stalePool, accounts: [staleAcc], model: 'gemini-4-neon' })
    assert.equal(staleView.stale, true)
    assert.equal(staleView.percent, 0)
    const staleStatus = { pool: stalePool, showHeaderBadge: true }
    setG('fetch', async (url: string) => ({
      ok: true,
      status: 200,
      json: async () => (String(url).includes('/session-view') ? staleView : staleStatus),
    }))
    modalHostManager.activeId = null
    agyModalStore.setOpen(false)
    publishStatusSnapshot(staleStatus as never)
    const Badge = createSessionStatus(locale as never, () => null)
    const container = dom.window.document.createElement('div')
    dom.window.document.body.appendChild(container)
    root = ReactDOMClient.createRoot(container)
    await testUtils.act(async () => {
      root.render(createElement(Badge, { sessionId: 'sess-stale' } as never))
      await new Promise((r) => setTimeout(r, 20))
    })
    const btn = container.querySelector('.agy-session-status-btn') as HTMLElement | null
    assert.ok(btn, 'header badge rendered')
    assert.match(btn!.textContent ?? '', /AGY · q98/)
    assert.equal((btn!.textContent ?? '').includes('0%'), false, 'stale 0% must not render as a bare percentage next to a green dot')
    assert.ok(btn!.querySelector('svg'), 'stale readout renders a refresh SVG indicator')
    assert.match(btn!.getAttribute('title') ?? '', /header\.quotaStale/, 'tooltip preserves stale detail')
  } finally {
    if (root) {
      await testUtils.act(async () => { root.unmount() })
    }
    agyModalStore.setOpen(prevOpen)
    modalHostManager.activeId = prevActive
    publishStatusSnapshot({ showHeaderBadge: true } as never)
    disposeStatusPolling()
    for (const [k, d] of saved.reverse()) {
      if (d !== undefined) Object.defineProperty(globalThis, k, d)
      else delete (globalThis as Record<string, unknown>)[k]
    }
    dom.window.close()
  }
})