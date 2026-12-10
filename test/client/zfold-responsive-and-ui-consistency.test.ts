import '../helpers/client-render.ts'
import { React, renderToStaticMarkup } from '../helpers/client-render.ts'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

import { GLOBAL_CSS } from '../../src/client/global-css.ts'
import { MODAL_CSS } from '../../src/client/modal-css.ts'
import { RESPONSIVE_CSS } from '../../src/client/responsive-css.ts'
import { resolveConsoleHealth } from '../../src/client/health.ts'
import { renderFamilyQuotaBar } from '../../src/client/sections/QuotaPanel.ts'
import { AccountsPanel } from '../../src/client/sections/AccountsPanel.ts'
import { renderCardWarmupNote } from '../../src/client/sections/AccountCardParts.ts'
import { AddGeminiKeyForm, GeminiKeyCard } from '../../src/client/sections/GeminiKeyCard.ts'
import { AccountOverflowMenu } from '../../src/client/sections/AccountOverflowMenu.ts'
import { ConversationsStorageRow } from '../../src/client/sections/ConversationsStorageRow.ts'
import { Modal } from '../../src/client/ui/Modal.ts'
import { createSettingsSection } from '../../src/client/sections/SettingsSection.ts'
import { en } from '../../src/client/locales/en.ts'
import { defaultPoolData, type ManagedAccount } from '../../src/common/pool-types.ts'
import type { StatusPayload } from '../../src/client/status.ts'

const req = createRequire(import.meta.url)
const { JSDOM } = req('jsdom') as { JSDOM: new (html?: string, opts?: Record<string, unknown>) => any }
const ReactDOMClient = req('react-dom/client') as any
const testUtils = req('react-dom/test-utils') as any
const createElement = (React as { createElement: (type: unknown, props?: unknown, ...children: unknown[]) => unknown }).createElement

const tEn = ((key: string, vars?: Record<string, string | number>) => {
  const raw = (en as Record<string, string>)[key] ?? key
  return vars ? raw.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? '')) : raw
}) as never

function sampleAccount(overrides: Partial<ManagedAccount> = {}): ManagedAccount {
  return {
    id: 'acc-1',
    alias: 'Primary',
    dir: '',
    enabled: true,
    createdAt: 1,
    quotas: {},
    cooldowns: {},
    ...overrides,
  }
}

test('RESPONSIVE_CSS enforces container-queried account grid, stacked settings opt-out, Z Fold, desktop modal, landscape, and touch rules', () => {
  assert.match(RESPONSIVE_CSS, /\.agy-console\s*\{[^}]*container-type:\s*inline-size;[^}]*container-name:\s*agy-console;/s)
  assert.match(RESPONSIVE_CSS, /\.agy-console\.agy-console-stacked\s*\{[^}]*container-name:\s*agy-console-stacked;/s)
  assert.match(RESPONSIVE_CSS, /\.agy-console-tabs\s*\{[\s\S]*position:\s*sticky/)
  assert.match(RESPONSIVE_CSS, /@container\s+agy-console\s*\(min-width:\s*720px\)[\s\S]*\.agy-account-grid[\s\S]*repeat\(2,\s*minmax\(0,\s*1fr\)\)/)
  assert.doesNotMatch(RESPONSIVE_CSS, /@media\s*\(min-width:\s*720px\)\s*\{[^}]*\.agy-account-grid/)
  assert.match(RESPONSIVE_CSS, /@media\s*\(min-width:\s*720px\)[\s\S]*\.agy-modal-panel/)
  assert.match(RESPONSIVE_CSS, /@media\s*\(min-width:\s*960px\)[\s\S]*\.agy-modal-panel/)
  assert.match(RESPONSIVE_CSS, /@media\s*\(max-height:\s*720px\)[\s\S]*\.agy-modal-panel/)
  assert.match(RESPONSIVE_CSS, /@media\s*\(max-width:\s*520px\)/)
  assert.match(RESPONSIVE_CSS, /@media\s*\(max-width:\s*380px\)/)
  assert.match(RESPONSIVE_CSS, /@media\s*\(hover:\s*hover\)/)
  assert.match(RESPONSIVE_CSS, /\.agy-card-hover:has\(\.agy-overflow-menu\)\s*\{[^}]*z-index:\s*\d+/s)
})

test('SettingsSection applies agy-console-stacked only when stacked is requested (issue #331)', () => {
  const fakeLocale = { bind: () => (key: string) => key }
  const Section = createSettingsSection(fakeLocale as never)
  const stackedHtml = renderToStaticMarkup(createElement(Section as never, { stacked: true }))
  assert.match(stackedHtml, /class="agy-console agy-console-stacked"/)

  const StackedSection = createSettingsSection(fakeLocale as never, { stacked: true })
  const stackedDefaultHtml = renderToStaticMarkup(createElement(StackedSection as never))
  assert.match(stackedDefaultHtml, /class="agy-console agy-console-stacked"/)

  const pluginsHtml = renderToStaticMarkup(createElement(Section as never, { isModal: false }))
  assert.match(pluginsHtml, /class="agy-console"/)
  assert.equal(pluginsHtml.includes('agy-console-stacked'), false)
})

test('resolveConsoleHealth keeps pool and gemini_api_key health states consistent', () => {
  const future = Date.now() + 60_000
  const basePool = defaultPoolData()
  const base: Partial<StatusPayload> = {
    authMode: 'google_pool',
    pool: { ...basePool, primaryAccountId: undefined },
  }
  assert.equal(resolveConsoleHealth(null).state, 'loading')
  assert.equal(resolveConsoleHealth({ ...(base as StatusPayload), dormantReason: 'no_bin' }).state, 'warn')
  assert.equal(resolveConsoleHealth({
    ...(base as StatusPayload),
    pool: { ...basePool, primaryAccountId: 'a1', accounts: [sampleAccount({ id: 'a1' })] },
  }).state, 'ready')
  assert.equal(resolveConsoleHealth({
    ...(base as StatusPayload),
    pool: { ...basePool, primaryAccountId: 'a1', accounts: [sampleAccount({ id: 'a1', authRequired: true })] },
  }).state, 'error')
  assert.equal(resolveConsoleHealth({
    ...(base as StatusPayload),
    pool: {
      ...basePool,
      primaryAccountId: 'a1',
      accounts: [sampleAccount({
        id: 'a1',
        quotas: { google: {}, argon: {}, anthropic: {}, openai: {} },
        cooldowns: {
          google: { cooldownUntil: future, reason: 'rate_limit', consecutiveFailures: 1 },
          argon: { cooldownUntil: future, reason: 'rate_limit', consecutiveFailures: 1 },
          anthropic: { cooldownUntil: future, reason: 'rate_limit', consecutiveFailures: 1 },
          openai: { cooldownUntil: future, reason: 'rate_limit', consecutiveFailures: 1 },
        },
      })],
    },
  }).state, 'warn')

  assert.equal(resolveConsoleHealth({
    ...(base as StatusPayload),
    authMode: 'gemini_api_key',
    geminiApiKey: { configured: false, masked: '', baseUrl: '' },
  }).state, 'needsAuth')
  assert.equal(resolveConsoleHealth({
    ...(base as StatusPayload),
    authMode: 'gemini_api_key',
    geminiApiKey: { configured: true, masked: 'AIza…1234', baseUrl: '' },
  }).state, 'ready')
})

test('renderFamilyQuotaBar scopes model cooldown pauses strictly to matching family and renders inline countdown', () => {
  const now = Date.now()
  const acc = sampleAccount({
    cooldowns: { anthropic: { cooldownUntil: now + 95_000, reason: 'rate_limit', consecutiveFailures: 1 } },
    modelCooldowns: {
      'gemini-3-pro-image': { cooldownUntil: now + 300_000, reason: 'rate_limit', consecutiveFailures: 1 },
    },
    quotas: { google: { remainingFraction: 0.9 }, anthropic: { remainingFraction: 0.5 } },
  })
  const googleHtml = renderToStaticMarkup(createElement('div', null, renderFamilyQuotaBar(tEn, 'Gemini', 'google', acc)))
  const anthropicHtml = renderToStaticMarkup(createElement('div', null, renderFamilyQuotaBar(tEn, 'Claude', 'anthropic', acc)))

  assert.ok(googleHtml.includes('gemini-3-pro-image'))
  assert.equal(anthropicHtml.includes('gemini-3-pro-image'), false)
  assert.match(anthropicHtml, /cooldown|m|s/i)
})

test('AccountOverflowMenu opens secondary actions on demand and closes cleanly on Escape', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
  const prevDoc = (globalThis as any).document
  const prevWin = (globalThis as any).window
  const prevAct = (globalThis as any).IS_REACT_ACT_ENVIRONMENT
  ;(globalThis as any).document = dom.window.document
  ;(globalThis as any).window = dom.window
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
  const acc1 = sampleAccount({ id: 'acc-1', alias: 'Alpha' })
  const acc2 = sampleAccount({ id: 'acc-2', alias: 'Beta' })
  const container = dom.window.document.createElement('div')
  dom.window.document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  try {
    await testUtils.act(async () => {
      root.render(createElement(AccountOverflowMenu as never, {
        t: tEn,
        acc: acc1,
        accIndex: 0,
        accounts: [acc1, acc2],
        pool: { ...defaultPoolData(), accounts: [acc1, acc2], primaryAccountId: 'acc-1' },
        displayAlias: 'Alpha',
        isEditingProxy: false,
        isEditingAlias: false,
        loadingAction: null,
        accountActionBusy: () => false,
        handlers: {
          moveAccount: async () => {},
          setActiveAccount: async () => {},
          beginReauth: async () => {},
          removeAccount: async () => {},
          toggleAccountEnabled: async () => {},
          refreshQuota: async () => {},
          warmupAccount: async () => {},
          saveProxy: async () => {},
          saveAlias: async () => {},
          clearCooldown: async () => {},
          setAccountCreditsOverride: async () => {},
          refreshAccountCredits: async () => {},
        },
        setEditingProxyId: () => {},
        setEditingAliasId: () => {},
      }))
    })
    assert.equal(container.querySelector('[role="menu"]'), null)
    const trigger = container.querySelector(`button[aria-label="${en['account.moreActions']}"]`) as HTMLButtonElement | null
    assert.ok(trigger)
    await testUtils.act(async () => { trigger.click() })
    const menu = container.querySelector('[role="menu"]')
    assert.ok(menu)
    const menuText = menu.textContent ?? ''
    assert.ok(menuText.includes(en['account.rename']))
    assert.ok(menuText.includes(en['proxy.button']))
    assert.ok(menuText.includes(en['account.creditsOverride']))
    assert.ok(menuText.includes(en['account.creditsCheck']))
    assert.ok(menuText.includes(en['account.moveUp']))
    assert.ok(menuText.includes(en['account.disable']))
    assert.ok(menuText.includes(en['account.removeTitle']))

    await testUtils.act(async () => {
      dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    assert.equal(container.querySelector('[role="menu"]'), null)
    await testUtils.act(async () => { root.unmount() })
  } finally {
    ;(globalThis as any).document = prevDoc
    ;(globalThis as any).window = prevWin
    ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = prevAct
    dom.window.close()
  }
})

test('ConversationsStorageRow makes zero fetch calls until expanded/clicked and renders backend list + dry-run stdout', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
  const prevDoc = (globalThis as any).document
  const prevWin = (globalThis as any).window
  const prevAct = (globalThis as any).IS_REACT_ACT_ENVIRONMENT
  const prevFetch = globalThis.fetch
  ;(globalThis as any).document = dom.window.document
  ;(globalThis as any).window = dom.window
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
  const calls: string[] = []
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    writable: true,
    value: async (url: string) => {
      calls.push(url)
      if (url.includes('/conversations/list')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            totalCount: 12,
            totalSize: '42.5 MB',
            items: [{ id: 'conv-1', size: '18.2 MB', modified: '2026-12-01 10:00', status: 'idle', title: 'Audit Session' }],
          }),
        }
      }
      if (url.includes('/conversations/clean')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, dryRun: true, stdout: 'Would remove 2 conversations (14.1 MB)', stderr: '' }),
        }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    },
  })

  const container = dom.window.document.createElement('div')
  dom.window.document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  try {
    await testUtils.act(async () => {
      root.render(createElement(ConversationsStorageRow as never, { t: tEn, showToast: () => {} }))
    })
    assert.equal(calls.length, 0, 'collapsed storage inspector must issue zero requests on mount')

    const toggle = container.querySelector('button.agy-disclosure-btn') as HTMLButtonElement | null
    assert.ok(toggle)
    await testUtils.act(async () => { toggle.click() })
    assert.equal(calls.length, 0, 'opening panel waits for explicit scan click')

    const scanBtn = Array.from(container.querySelectorAll('button')).find((b: any) => (b.textContent ?? '').includes(en['convs.scan'])) as HTMLButtonElement | undefined
    assert.ok(scanBtn)
    await testUtils.act(async () => {
      scanBtn.click()
      await new Promise((r) => setTimeout(r, 15))
    })
    assert.equal(calls.some((u) => u.includes('/conversations/list')), true)
    assert.ok((container.textContent ?? '').includes('Audit Session'))
    assert.ok((container.textContent ?? '').includes('42.5 MB'))

    const previewBtn = Array.from(container.querySelectorAll('button')).find((b: any) => (b.textContent ?? '').includes(en['convs.previewClean'])) as HTMLButtonElement | undefined
    assert.ok(previewBtn)
    await testUtils.act(async () => {
      previewBtn.click()
      await new Promise((r) => setTimeout(r, 15))
    })
    assert.ok((container.textContent ?? '').includes('Would remove 2 conversations'))
    assert.ok((container.textContent ?? '').includes('Confirm clean (2)'))
    await testUtils.act(async () => { root.unmount() })
  } finally {
    Object.defineProperty(globalThis, 'fetch', { configurable: true, writable: true, value: prevFetch })
    ;(globalThis as any).document = prevDoc
    ;(globalThis as any).window = prevWin
    ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = prevAct
    dom.window.close()
  }
})

test('resolveConsoleHealth, GeminiKeyCard, AddGeminiKeyForm, and AccountsPanel pin precedence support pool_fallback multi-key states', () => {
  const now = Date.now()
  const future = now + 60_000
  const basePool = defaultPoolData()
  const cooledAccount = sampleAccount({
    id: 'a1',
    quotas: { google: {}, argon: {}, anthropic: {}, openai: {} },
    cooldowns: {
      google: { cooldownUntil: future, reason: 'quota', consecutiveFailures: 1 },
      argon: { cooldownUntil: future, reason: 'quota', consecutiveFailures: 1 },
      anthropic: { cooldownUntil: future, reason: 'quota', consecutiveFailures: 1 },
      openai: { cooldownUntil: future, reason: 'quota', consecutiveFailures: 1 },
    },
  })

  // L1 cooling + L2 credits available -> ready
  assert.equal(resolveConsoleHealth({
    authMode: 'pool_fallback',
    useG1Credits: true,
    pool: { ...basePool, primaryAccountId: 'a1', accounts: [{ ...cooledAccount, aiCreditsBalance: 25 }] },
  } as StatusPayload, now).state, 'ready')

  // L1 cooling + L3 key ready -> ready
  const statusWithKeys: StatusPayload = {
    authMode: 'pool_fallback',
    useG1Credits: false,
    pool: { ...basePool, primaryAccountId: 'a1', accounts: [cooledAccount] },
    geminiKeyPool: {
      activeKeyId: 'k1',
      resolvedActiveKeyId: 'k1',
      keys: [
        { id: 'k1', alias: 'Alpha Key', masked: 'AIza...1111', baseUrl: '', enabled: true, createdAt: 1 },
        { id: 'k2', alias: 'Beta Key', masked: 'AIza...2222', baseUrl: 'https://relay.example.com', enabled: true, createdAt: 2, cooldownUntil: future },
      ],
    },
  }
  assert.equal(resolveConsoleHealth(statusWithKeys, now).state, 'ready')

  // L1 cooling + all fallback tiers cooling -> warn
  assert.equal(resolveConsoleHealth({
    ...statusWithKeys,
    geminiKeyPool: {
      activeKeyId: 'k2',
      keys: [{ id: 'k2', alias: 'Beta Key', masked: 'AIza...2222', baseUrl: '', enabled: true, createdAt: 2, cooldownUntil: future }],
    },
  }, now).state, 'warn')

  // pool_fallback with 0 OAuth accounts: cooling keys -> warn, all enabled keys authInvalid -> error (never needsAuth)
  assert.equal(resolveConsoleHealth({
    authMode: 'pool_fallback',
    pool: { ...basePool, accounts: [] },
    geminiKeyPool: {
      activeKeyId: 'k2',
      keys: [{ id: 'k2', alias: 'Beta Key', masked: 'AIza...2222', baseUrl: '', enabled: true, createdAt: 2, cooldownUntil: future }],
    },
  } as StatusPayload, now).state, 'warn')
  assert.equal(resolveConsoleHealth({
    authMode: 'pool_fallback',
    pool: { ...basePool, accounts: [] },
    geminiKeyPool: {
      activeKeyId: 'k2',
      keys: [{ id: 'k2', alias: 'Bad Key', masked: 'AIza...3333', baseUrl: '', enabled: true, createdAt: 2, authInvalid: true }],
    },
  } as StatusPayload, now).state, 'error')

  const keyCardHtml = renderToStaticMarkup(createElement(GeminiKeyCard as never, {
    t: tEn,
    entry: statusWithKeys.geminiKeyPool!.keys[0],
    unifiedIndex: 1,
    unifiedTotal: 3,
    isActive: true,
    isPinned: false,
    inactiveInStrategy: false,
    busy: false,
    reorderBusy: false,
    onSave: async () => undefined,
  }))
  assert.ok(keyCardHtml.includes('Alpha Key'))
  assert.ok(keyCardHtml.includes(en['geminiKey.setActive']), 'unpinned active key still exposes Set Active button')

  const addFormHtml = renderToStaticMarkup(createElement(AddGeminiKeyForm as never, {
    t: tEn,
    busy: false,
    onSave: async () => undefined,
    onCancel: () => {},
  }))
  assert.ok(addFormHtml.includes(en['geminiKey.addBtn']))

  // Under pool_fallback + manual_order, a sole Gemini Key can still be pinned when OAuth won google pin,
  // and once Gemini Key has newer manualPinAt >= oauthPinAt it preempts OAuth google pin cleanly.
  const readyOAuth = sampleAccount({
    id: 'a1',
    alias: 'OAuthOne',
    quotas: { google: { remainingFraction: 0.9 }, anthropic: { remainingFraction: 0.9 } },
  })
  const noopHandlers = {
    moveAccount: async () => {},
    setActiveAccount: async () => {},
    removeAccount: async () => {},
    toggleAccountEnabled: async () => {},
    refreshQuota: async () => {},
    warmupAccount: async () => {},
    saveProxy: async () => {},
    saveAlias: async () => {},
    clearCooldown: async () => {},
  }
  const basePanelProps = {
    t: tEn,
    accounts: [readyOAuth],
    loadingAction: null,
    proxyInputs: {},
    setProxyInputs: () => {},
    editingProxyId: null,
    setEditingProxyId: () => {},
    aliasInputs: {},
    setAliasInputs: () => {},
    editingAliasId: null,
    setEditingAliasId: () => {},
    expandedModels: { 'a1': true },
    toggleExpand: () => {},
    optimisticActiveByFamily: {},
    geminiKeys: [statusWithKeys.geminiKeyPool!.keys[0]!],
    activeGeminiKeyId: 'k1',
    pinnedGeminiKeyId: 'k1',
    authMode: 'pool_fallback',
    poolSelectionPolicy: 'manual_order',
    handlers: noopHandlers,
  }
  const oauthWinsHtml = renderToStaticMarkup(createElement(AccountsPanel as never, {
    ...basePanelProps,
    pool: {
      ...basePool,
      accounts: [readyOAuth],
      activeAccountIds: { google: 'a1', anthropic: 'a1' },
      manualPinAtByFamily: { google: 2000, anthropic: 2000 },
    },
    geminiKeyManualPinAt: 1000,
  }))
  assert.ok(oauthWinsHtml.includes(`>${en['geminiKey.setActive']}<`), 'key behind OAuth manualPinAt must offer Set Active')
  assert.equal(oauthWinsHtml.includes(`>${en['geminiKey.activeBadge']}<`), false)
  assert.equal(oauthWinsHtml.includes(`${en['account.setActive']}<`), false, 'pinned OAuth Gemini & Claude rows hide Set active')

  const keyWinsHtml = renderToStaticMarkup(createElement(AccountsPanel as never, {
    ...basePanelProps,
    pool: {
      ...basePool,
      accounts: [readyOAuth],
      activeAccountIds: { google: 'a1', anthropic: 'a1' },
      manualPinAtByFamily: { google: 2000, anthropic: 2000 },
    },
    geminiKeyManualPinAt: 3000,
  }))
  assert.ok(keyWinsHtml.includes(`>${en['geminiKey.activeBadge']}<`), 'winning pinned Gemini key shows active badge')
  assert.equal(keyWinsHtml.includes(`>${en['geminiKey.setActive']}<`), false, 'winning pinned Gemini key hides Set Active')
  assert.ok(keyWinsHtml.includes(`${en['account.setActive']}<`), 'OAuth Gemini row yields pin to winning Gemini key and exposes Set active')
})

test('Escape inside AccountOverflowMenu closes only the menu before closing enclosing Modal', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
  const prevDoc = (globalThis as any).document
  const prevWin = (globalThis as any).window
  const prevAdd = (globalThis as any).addEventListener
  const prevRem = (globalThis as any).removeEventListener
  const prevAct = (globalThis as any).IS_REACT_ACT_ENVIRONMENT
  ;(globalThis as any).document = dom.window.document
  ;(globalThis as any).window = dom.window
  ;(globalThis as any).addEventListener = dom.window.addEventListener.bind(dom.window)
  ;(globalThis as any).removeEventListener = dom.window.removeEventListener.bind(dom.window)
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
  const acc1 = sampleAccount({ id: 'acc-1', alias: 'Alpha' })
  const container = dom.window.document.createElement('div')
  dom.window.document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  let modalCloses = 0
  try {
    await testUtils.act(async () => {
      root.render(createElement(Modal as never, {
        heading: 'Console',
        closeLabel: 'Close',
        onClose: () => { modalCloses++ },
        children: createElement(AccountOverflowMenu as never, {
          t: tEn,
          acc: acc1,
          accIndex: 0,
          accounts: [acc1],
          pool: { ...defaultPoolData(), accounts: [acc1], primaryAccountId: 'acc-1' },
          displayAlias: 'Alpha',
          isEditingProxy: false,
          isEditingAlias: false,
          loadingAction: null,
          accountActionBusy: () => false,
          handlers: {
            moveAccount: async () => {},
            setActiveAccount: async () => {},
            removeAccount: async () => {},
            toggleAccountEnabled: async () => {},
            refreshQuota: async () => {},
            warmupAccount: async () => {},
            saveProxy: async () => {},
            saveAlias: async () => {},
            clearCooldown: async () => {},
          },
          setEditingProxyId: () => {},
          setEditingAliasId: () => {},
        }),
      }))
    })
    const trigger = container.querySelector(`button[aria-label="${en['account.moreActions']}"]`) as HTMLButtonElement | null
    assert.ok(trigger)
    await testUtils.act(async () => { trigger.click() })
    assert.ok(container.querySelector('[role="menu"]'))

    await testUtils.act(async () => {
      dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    assert.equal(container.querySelector('[role="menu"]'), null, 'first Escape must close only the open overflow menu')
    assert.equal(modalCloses, 0, 'first Escape must not close the parent Modal')

    await testUtils.act(async () => {
      dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    assert.equal(modalCloses, 1, 'second Escape must close the Modal once the menu is dismissed')
    await testUtils.act(async () => { root.unmount() })
  } finally {
    ;(globalThis as any).document = prevDoc
    ;(globalThis as any).window = prevWin
    ;(globalThis as any).addEventListener = prevAdd
    ;(globalThis as any).removeEventListener = prevRem
    ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = prevAct
    dom.window.close()
  }
})

test('modal symmetry, anti-clipping CSS, sticky tab backdrop, and aligned quota columns hold', () => {
  assert.match(MODAL_CSS, /\.agy-modal-body\s*\{[^}]*scrollbar-gutter:\s*stable both-edges/)
  assert.match(GLOBAL_CSS, /--agy-shadow-card-primary:\s*inset 0 0 0 1px/)
  assert.match(GLOBAL_CSS, /\.agy-console\s*\{[^}]*overflow-clip-margin:\s*10px[^}]*padding:\s*0 4px 4px 4px/s)
  assert.match(GLOBAL_CSS, /\.agy-console \*,\s*\.agy-console \*::before,\s*\.agy-console \*::after\s*\{\s*box-sizing:\s*border-box;\s*\}/)
  assert.match(RESPONSIVE_CSS, /\.agy-console-tabs-wrap\s*\{[^}]*position:\s*sticky[^}]*background:\s*var\(--agy-bg-panel\)/s)
  assert.match(RESPONSIVE_CSS, /\.agy-card-hover:has\(\.agy-overflow-menu\)\s*\{[^}]*contain:\s*style;/s)
  assert.match(RESPONSIVE_CSS, /@container\s+agy-console\s*\(min-width:\s*720px\)[\s\S]*width:\s*132px\s*!important/)
  assert.match(RESPONSIVE_CSS, /@container\s+agy-console\s*\(min-width:\s*900px\)[\s\S]*width:\s*146px\s*!important/)
  const modalHtml = renderToStaticMarkup(createElement(Modal as never, {
    heading: 'Console', closeLabel: 'Close', onClose: () => {}, children: createElement('div', null, 'body'),
  }))
  assert.match(modalHtml, /class="agy-modal-body"[^>]*padding:0 14px 18px 14px;box-sizing:border-box/)
})

test('AccountsPanel keeps cards decluttered while preserving active borders, cooling hints, and failed warmup errors', () => {
  const futureMs = Date.now() + 3_600_000
  const future = new Date(futureMs).toISOString()
  const a1 = sampleAccount({
    id: 'a1', alias: 'Alb',
    quotas: { google: { remainingFraction: 0.9, resetTime: future }, anthropic: { remainingFraction: 0.9, resetTime: future } },
  })
  const a2 = sampleAccount({
    id: 'a2', alias: 'Hand',
    cooldowns: { anthropic: { cooldownUntil: futureMs, reason: 'rate limit', consecutiveFailures: 1 } },
    quotas: { google: { remainingFraction: 0.9, resetTime: future }, anthropic: { remainingFraction: 0.1, resetTime: future } },
  })
  const noop = async () => {}
  const handlers = {
    moveAccount: noop, setActiveAccount: noop, removeAccount: noop, toggleAccountEnabled: noop,
    refreshQuota: noop, warmupAccount: noop, saveProxy: noop, saveAlias: noop, clearCooldown: noop,
  }
  const common = {
    t: tEn, accounts: [a1, a2], loadingAction: null, proxyInputs: {}, setProxyInputs: () => {},
    editingProxyId: null, setEditingProxyId: () => {}, aliasInputs: {}, setAliasInputs: () => {},
    editingAliasId: null, setEditingAliasId: () => {}, expandedModels: {}, toggleExpand: () => {},
    optimisticActiveByFamily: {}, handlers,
  }
  const pinnedHtml = renderToStaticMarkup(createElement(AccountsPanel as never, {
    ...common,
    pool: { ...defaultPoolData(), accounts: [a1, a2], activeAccountIds: { google: 'a2', anthropic: 'a1' }, manualPinAtByFamily: { google: 100, anthropic: 200 } },
  }))
  assert.match(pinnedHtml, /#3b82f6/)
  assert.equal(pinnedHtml.includes('Active:'), false)
  assert.equal(pinnedHtml.includes('Next:'), false)
  assert.equal(pinnedHtml.includes('(Claude active)'), false)
  assert.equal(pinnedHtml.includes('(Claude next)'), false)
  assert.ok(pinnedHtml.includes('(Claude cooling down)'))
  assert.equal(pinnedHtml.includes('border-color:'), false)

  const predictedHtml = renderToStaticMarkup(createElement(AccountsPanel as never, {
    ...common,
    accounts: [a1],
    pool: { ...defaultPoolData(), accounts: [a1], activeAccountIds: {}, resolvedActiveAccountIds: { google: 'a1', anthropic: 'a1' } },
  }))
  assert.equal(predictedHtml.includes('Next:'), false)
  assert.equal(/1px dashed rgba\(139,\s*92,\s*246/.test(predictedHtml), false)

  const skipState = { accountId: 'a1', alias: 'Alb', probed: 0, succeeded: 0, skipped: 1, failed: 0, lastStatus: 'skipped' as const, skipReason: 'All weekly quota windows in cooldown or not yet due for reset' }
  const okState = { accountId: 'a1', alias: 'Alb', probed: 1, succeeded: 1, skipped: 0, failed: 0, lastStatus: 'ok' as const }
  const failedState = { accountId: 'a1', alias: 'Alb', probed: 1, succeeded: 0, skipped: 0, failed: 1, lastStatus: 'failed' as const, lastError: 'quota endpoint failed' }
  assert.equal(renderCardWarmupNote(tEn, skipState), null)
  assert.equal(renderCardWarmupNote(tEn, okState), null)
  const failedHtml = renderToStaticMarkup(createElement('div', null, renderCardWarmupNote(tEn, failedState) as any))
  assert.ok(failedHtml.includes('agy-card-warmup-failed'))
  assert.ok(failedHtml.includes('quota endpoint failed'))
})
