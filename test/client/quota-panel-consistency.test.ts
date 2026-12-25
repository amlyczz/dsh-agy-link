// Card consistency: a single account card renders a plan badge, per-family quota
// bars, a failure note and timestamps that come from different fields. These
// tests pin the two ways it used to contradict itself (reported 2026-11-23):
//   • a bare stale percentage whose 5-hour boundary had passed 33 hours earlier
//   • a "free-tier account" note on a card that also showed a Pro badge + 5h bar
// Imports this helper FIRST: it installs the `require('react')` shim the client
// modules expect before any of them is evaluated.
import { React, renderToStaticMarkup } from '../helpers/client-render.ts'
import test from 'node:test'
import assert from 'node:assert/strict'

import { BRAND_COLORS } from '../../src/client/brand-icons.ts'
import { activeCardAccentStyle, familyAccentColor } from '../../src/client/icons.ts'
import { AccountsPanel } from '../../src/client/sections/AccountsPanel.ts'
import { GeminiKeyCard } from '../../src/client/sections/GeminiKeyCard.ts'
import { renderFamilyQuotaBar, renderQuotaUnavailableNote } from '../../src/client/sections/QuotaPanel.ts'

const createElement = (React as { createElement: (type: unknown, props?: unknown, ...children: unknown[]) => unknown }).createElement

const t = ((key: string, vars?: Record<string, string | number>) =>
  vars === undefined ? key : `${key}[${Object.values(vars).join(',')}]`) as never

function account(overrides: Record<string, unknown> = {}) {
  return {
    id: 'acc_1',
    alias: 'test',
    dir: '',
    enabled: true,
    createdAt: 1,
    cooldowns: {},
    quotas: {},
    ...overrides,
  } as never
}

const HOUR = 3_600_000

test('an expired 5h boundary below 100% carries a stale marker instead of a bare percentage', () => {
  const tree = renderToStaticMarkup(renderFamilyQuotaBar(t, 'Gemini', 'google', account({
    quotas: {
      google: {
        remainingFraction: 0.91,
        resetTime: new Date(Date.now() - 33 * HOUR).toISOString(),
        updatedAt: Date.now() - 30 * HOUR,
      },
    },
  }), false))
  assert.ok(tree.includes('quota.windowResetStale'), 'expired boundary must not render a bare 91%')
})

test('a full window whose boundary passed still reads as "reset · available"', () => {
  const tree = renderToStaticMarkup(renderFamilyQuotaBar(t, 'Gemini', 'google', account({
    quotas: {
      google: {
        remainingFraction: 1,
        resetTime: new Date(Date.now() - 60_000).toISOString(),
        updatedAt: Date.now(),
      },
    },
  }), false))
  assert.ok(tree.includes('quota.windowReset'))
  assert.equal(tree.includes('quota.windowResetStale'), false, '100% needs no stale warning')
})

test('a live window gets no reset or stale marker at all', () => {
  const tree = renderToStaticMarkup(renderFamilyQuotaBar(t, 'Gemini', 'google', account({
    quotas: {
      google: {
        remainingFraction: 0.5,
        resetTime: new Date(Date.now() + HOUR).toISOString(),
        updatedAt: Date.now(),
      },
    },
  }), false))
  assert.equal(tree.includes('quota.windowReset'), false)
})

test('no_summary_access must not call a 5h-capable account free-tier', () => {
  const tree = renderToStaticMarkup(renderQuotaUnavailableNote(t, account({
    quotas: {
      google: {
        remainingFraction: 0.9,
        resetTime: new Date(Date.now() + HOUR).toISOString(),
        updatedAt: Date.now(),
      },
    },
    quotaUnavailable: { reason: 'no_summary_access', since: Date.now() - 1_000, retryAfter: Date.now() + 1_000 },
  })))
  assert.ok(tree.includes('no_summary_access_paid'), 'a paid account gets the neutral refusal wording')
})

test('no_summary_access still reads as free-tier when no 5h window exists', () => {
  const tree = renderToStaticMarkup(renderQuotaUnavailableNote(t, account({
    quotas: {
      google: {
        weeklyFraction: 0.7,
        weeklyResetTime: new Date(Date.now() + 3 * 24 * HOUR).toISOString(),
        updatedAt: Date.now(),
      },
    },
    quotaUnavailable: { reason: 'no_summary_access', since: Date.now() - 1_000, retryAfter: Date.now() + 1_000 },
  })))
  assert.ok(tree.includes('quota.unavailable.no_summary_access'), 'weekly-only accounts keep the free-tier wording')
  assert.equal(tree.includes('no_summary_access_paid'), false)
})

test('the note reports the OLDEST family stamp, never the freshest', () => {
  const oldest = Date.now() - 30 * HOUR
  const tree = renderToStaticMarkup(renderQuotaUnavailableNote(t, account({
    quotas: {
      google: { remainingFraction: 0.9, updatedAt: oldest },
      argon: { weeklyFraction: 1, weeklyResetTime: new Date(Date.now() + HOUR).toISOString(), updatedAt: Date.now() },
    },
    quotaUnavailable: { reason: 'no_summary_access', since: oldest, retryAfter: Date.now() + HOUR },
  })))
  assert.ok(tree.includes('quota.unavailableSince'), 'the stale stamp must be surfaced')
  const d = new Date(oldest)
  const stamp = `${d.getMonth() + 1}/${d.getDate()} ${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`
  assert.ok(tree.includes(stamp), `expected the oldest stamp ${stamp} in ${tree}`)
})

test('a predicted family shows the muted badge AND the pin action', () => {
  const tree = renderToStaticMarkup(renderFamilyQuotaBar(t, 'Gemini', 'google', {
    id: 'acc_1', alias: 'a', dir: '', enabled: true, createdAt: 1, cooldowns: {},
    quotas: {
      google: {
        remainingFraction: 0.8,
        resetTime: new Date(Date.now() + 3_600_000).toISOString(),
        updatedAt: Date.now(),
      },
    },
  } as never, false, { isActive: true, predicted: true, canSetActive: true, onSetActive: () => {} }))
  assert.ok(tree.includes('account.predictedInUse'), 'said out loud that it is only predicted')
  assert.ok(tree.includes('account.setActive'), 'and pinnable, so it can be made real')
  assert.ok(tree.includes(`color-mix(in srgb, ${BRAND_COLORS.gemini} 55%`), 'predicted bar uses softened family brand border')
})

test('family quota bars and badges match their brand colors when pinned', () => {
  const future = new Date(Date.now() + HOUR).toISOString()
  const cases = [
    ['google', 'Gemini', BRAND_COLORS.gemini],
    ['anthropic', 'Claude', BRAND_COLORS.claude],
  ] as const
  for (const [family, label, color] of cases) {
    assert.equal(familyAccentColor(family), color)
    const html = renderToStaticMarkup(renderFamilyQuotaBar(t, label, family, account({
      quotas: { [family]: { remainingFraction: 0.8, resetTime: future, updatedAt: Date.now() } },
    }), false, { isActive: true, predicted: false }))
    assert.ok(html.includes(`border:1px solid ${color}`), `${family} active quota bar uses ${color} border`)
    assert.ok(html.includes(`color-mix(in srgb, ${color} 13%, transparent)`), `${family} in-use badge uses ${color} tint`)
  }
})

test('activeCardAccentStyle uses solid ring for one brand and gradient border for multiple brands', () => {
  assert.deepEqual(activeCardAccentStyle([]), {})
  const single = activeCardAccentStyle([BRAND_COLORS.claude])
  assert.equal(single.border, `1px solid ${BRAND_COLORS.claude}`)
  assert.equal(single['--agy-card-accent'], BRAND_COLORS.claude)
  assert.ok(single.boxShadow?.includes(BRAND_COLORS.claude))

  const deduped = activeCardAccentStyle([BRAND_COLORS.gemini, BRAND_COLORS.gemini])
  assert.equal(deduped.border, `1px solid ${BRAND_COLORS.gemini}`, 'google + argon collapse to one Gemini ring')

  const multi = activeCardAccentStyle([BRAND_COLORS.gemini, BRAND_COLORS.claude])
  assert.equal(multi.border, '1.5px solid transparent')
  assert.ok(multi.backgroundImage?.includes(`linear-gradient(135deg, ${BRAND_COLORS.gemini}, ${BRAND_COLORS.claude})`))
  assert.equal(multi.backgroundClip, 'padding-box, border-box')
})

test('AccountsPanel and GeminiKeyCard tint active card frames by pinned family brand color', () => {
  const future = new Date(Date.now() + HOUR).toISOString()
  const a1 = account({
    id: 'a1', alias: 'Multi',
    quotas: {
      google: { remainingFraction: 0.8, resetTime: future },
      anthropic: { remainingFraction: 0.7, resetTime: future },
    },
  })
  const a2 = account({
    id: 'a2', alias: 'ClaudeOnly',
    quotas: {
      google: { remainingFraction: 0.8, resetTime: future },
      anthropic: { remainingFraction: 0.7, resetTime: future },
    },
  })
  const noop = async () => {}
  const html = renderToStaticMarkup(createElement(AccountsPanel as never, {
    t,
    accounts: [a1, a2],
    pool: {
      version: 1, mode: 'sequential', defaultCooldownMs: 60_000, maxCooldownMs: 3_600_000,
      accounts: [a1, a2],
      activeAccountIds: { google: 'a1', anthropic: 'a1' },
    },
    loadingAction: null,
    proxyInputs: {}, setProxyInputs: () => {}, editingProxyId: null, setEditingProxyId: () => {},
    aliasInputs: {}, setAliasInputs: () => {}, editingAliasId: null, setEditingAliasId: () => {},
    expandedModels: {}, toggleExpand: () => {},
    handlers: {
      moveAccount: noop, setActiveAccount: noop, removeAccount: noop, toggleAccountEnabled: noop,
      refreshQuota: noop, warmupAccount: noop, saveProxy: noop, saveAlias: noop, clearCooldown: noop,
    },
  }))
  assert.ok(html.includes(`linear-gradient(135deg, ${BRAND_COLORS.gemini}, ${BRAND_COLORS.claude})`), 'multi-family pinned card gets diagonal brand gradient')

  const claudeOnlyHtml = renderToStaticMarkup(createElement(AccountsPanel as never, {
    t,
    accounts: [a1, a2],
    pool: {
      version: 1, mode: 'sequential', defaultCooldownMs: 60_000, maxCooldownMs: 3_600_000,
      accounts: [a1, a2],
      activeAccountIds: { google: 'a1', anthropic: 'a2' },
    },
    loadingAction: null,
    proxyInputs: {}, setProxyInputs: () => {}, editingProxyId: null, setEditingProxyId: () => {},
    aliasInputs: {}, setAliasInputs: () => {}, editingAliasId: null, setEditingAliasId: () => {},
    expandedModels: {}, toggleExpand: () => {},
    handlers: {
      moveAccount: noop, setActiveAccount: noop, removeAccount: noop, toggleAccountEnabled: noop,
      refreshQuota: noop, warmupAccount: noop, saveProxy: noop, saveAlias: noop, clearCooldown: noop,
    },
  }))
  assert.ok(claudeOnlyHtml.includes(`border:1px solid ${BRAND_COLORS.claude}`), 'claude-only pinned card gets Claude brand ring')

  const keyHtml = renderToStaticMarkup(createElement(GeminiKeyCard as never, {
    t,
    entry: { id: 'k1', alias: 'Key 1', masked: 'AIza...1234', enabled: true },
    unifiedIndex: 0, unifiedTotal: 1, isActive: true, isPinned: true, inactiveInStrategy: false,
    busy: false, reorderBusy: false, onSave: async () => true,
  }))
  assert.ok(keyHtml.includes(`border:1px solid ${BRAND_COLORS.gemini}`), 'active GeminiKeyCard uses Gemini brand ring')
})
