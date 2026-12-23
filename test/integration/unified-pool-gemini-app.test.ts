import '../helpers/client-render.ts'
import { React, renderToStaticMarkup } from '../helpers/client-render.ts'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  extractAppIdsFromUnified,
  resolveUnifiedCredentialOrder,
  syncUnifiedOrderForSubset,
} from '../../src/common/credential-order.ts'
import { GEMINI_APP_MODEL_LINEUP } from '../../src/common/gemini-app-models.ts'
import { geminiAppAccountId } from '../../src/common/gemini-app-types.ts'
import { defaultPoolData } from '../../src/common/pool-types.ts'
import { defaultConfig } from '../../src/common/types.ts'
import { resolveUnifiedChannelRoute } from '../../src/domain/accounts/waterfall.ts'
import { streamUnifiedWithGeminiApp } from '../../src/host/adapter-stream.ts'
import { GeminiAppHostService } from '../../src/host/gemini-app-service.ts'
import { createAdapterSync } from '../../src/host/plugin-wiring.ts'
import { listAvailableModels, resolveActiveCredentialKind } from '../../src/provider/model-resolution.ts'
import { zh } from '../../src/client/locales/zh.ts'
import { AccountsPanel } from '../../src/client/sections/AccountsPanel.ts'
import { GeminiAppCard, type GeminiAppPoolController } from '../../src/client/sections/GeminiAppPanel.ts'

const nodeRequire = createRequire(import.meta.url)
const { JSDOM } = nodeRequire('jsdom') as { JSDOM: new (html?: string, opts?: Record<string, unknown>) => any }
const ReactDOMClient = nodeRequire('react-dom/client') as any
const testUtils = nodeRequire('react-dom/test-utils') as any
const createElement = (React as { createElement: (type: unknown, props?: unknown, ...children: unknown[]) => unknown }).createElement

function makeTranslator(dict: Record<string, string>) {
  return ((key: string, vars?: Record<string, string | number>) => {
    const raw = dict[key] ?? key
    return vars ? raw.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? '')) : raw
  }) as never
}

describe('Unified pool across OAuth, AI Credits, Gemini Key, and Gemini App', () => {
  it('interleaves OAuth, Gemini Key, and Gemini App tokens in credentialOrder', () => {
    const refs = resolveUnifiedCredentialOrder(
      ['acc_1', 'acc_2'],
      ['k1'],
      ['gemini_app:g1', 'acc_2', 'gemini_key:k1'],
      ['g1', 'g2'],
    )
    assert.deepEqual(
      refs.map((r) => `${r.kind}:${r.token}`),
      [
        'gemini_app:gemini_app:g1',
        'oauth:acc_2',
        'gemini_key:gemini_key:k1',
        'oauth:acc_1',
        'gemini_app:gemini_app:g2',
      ],
    )
    assert.deepEqual(extractAppIdsFromUnified(refs.map((r) => r.token), new Set(['g1', 'g2'])), ['g1', 'g2'])
    assert.deepEqual(
      syncUnifiedOrderForSubset(['gemini_app:g1', 'acc_2', 'gemini_app:g2'], 'gemini_app', ['gemini_app:g2', 'gemini_app:g1']),
      ['gemini_app:g2', 'acc_2', 'gemini_app:g1'],
    )
  })

  it('routes sequentially through unified credentialOrder and falls back to AI Credits', () => {
    const now = 10_000
    const basePool = {
      ...defaultPoolData(),
      accounts: [{
        id: 'acc_1',
        alias: 'OAuth 1',
        dir: '',
        enabled: true,
        createdAt: 1,
        useG1Credits: true,
        cooldowns: { google: { cooldownUntil: now + 60_000, reason: 'rate_limit', consecutiveFailures: 1 } },
        quotas: { google: { remainingFraction: 0.5, updatedAt: now } },
      }],
    }
    const keyPool = {
      version: 1 as const,
      keys: [{
        id: 'k1',
        alias: 'Key 1',
        apiKey: 'AIzaTest1234',
        baseUrl: '',
        enabled: true,
        createdAt: 1,
      }],
    }
    const geminiAppPool = {
      version: 1 as const,
      policy: 'manual_order' as const,
      activeAccountId: 'g1',
      accounts: [{
        id: 'g1',
        alias: 'Win App',
        driverKind: 'local-windows' as const,
        enabled: true,
        totalTasks: 0,
        successfulTasks: 0,
        failedTasks: 0,
        createdAt: 1,
      }],
    }
    const cfg = {
      ...defaultConfig(),
      authMode: 'pool_fallback' as const,
      poolSelectionPolicy: 'manual_order' as const,
      useG1Credits: true,
      credentialOrder: ['acc_1', 'gemini_app:g1', 'gemini_key:k1'],
    }

    // acc_1 is cooling -> #2 gemini_app:g1 is selected for Gemini App model
    const d1 = resolveUnifiedChannelRoute({
      cfg,
      poolData: basePool,
      keyPool,
      geminiAppConfig: { enabled: true, active: false },
      geminiAppPool,
      geminiAppDriverKinds: ['local-windows'],
      purpose: 'chat',
      family: 'google',
      model: 'gemini-4-hydrogen',
      now,
    })
    assert.equal(d1.kind, 'selected')
    if (d1.kind === 'selected') {
      assert.equal(d1.tier, 'gemini_app')
      if (d1.tier === 'gemini_app') assert.equal(d1.appAccount.id, 'g1')
    }

    // When g1 is avoided -> #3 gemini_key:k1 is selected next
    const d2 = resolveUnifiedChannelRoute({
      cfg,
      poolData: basePool,
      keyPool,
      geminiAppConfig: { enabled: true, active: false },
      geminiAppPool,
      geminiAppDriverKinds: ['local-windows'],
      purpose: 'chat',
      family: 'google',
      model: 'gemini-4-hydrogen',
      avoidAccountIds: ['gemini_app:g1'],
      now,
    })
    assert.equal(d2.kind, 'selected')
    if (d2.kind === 'selected') assert.equal(d2.tier, 'gemini_api_key')

    // For Claude model -> skips both Gemini App and Gemini Key, falls back to L2 AI Credits
    const d3 = resolveUnifiedChannelRoute({
      cfg,
      poolData: basePool,
      keyPool,
      geminiAppConfig: { enabled: true, active: false },
      geminiAppPool,
      geminiAppDriverKinds: ['local-windows'],
      purpose: 'chat',
      family: 'anthropic',
      model: 'claude-4.5-sonnet',
      now,
    })
    assert.equal(d3.kind, 'selected')
    if (d3.kind === 'selected') assert.equal(d3.tier, 'pool_credits')
  })

  it('fails over cleanly between Gemini App and Agy in pool_fallback mode before emitting text', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'unified-stream-failover-'))
    try {
      const cfg = {
        ...defaultConfig(),
        authMode: 'pool_fallback' as const,
        poolSelectionPolicy: 'manual_order' as const,
        credentialOrder: ['gemini_app:g1', 'acc_1'],
      }
      const gaSvc = new GeminiAppHostService({ baseDir: dir, resolveWorkdir: () => dir })
      const acc = gaSvc.addAccount({ id: 'g1', alias: 'Win', driverKind: 'local-windows' })
      gaSvc.updateConfig({ enabled: true, active: true })
      const calls: string[] = []
      const chunks: string[] = []

      for await (const ch of streamUnifiedWithGeminiApp({
        deps: {
          getConfig: () => cfg,
          catalog: {} as never,
          store: {} as never,
          bin: () => null,
          acquire: async () => () => {},
          runs: {} as never,
        },
        effective: { model: 'gemini-4-hydrogen', messages: [{ role: 'user', content: 'hi' }], purpose: 'chat' } as never,
        geminiApp: {
          canServe: () => true,
          stream: async function* () { throw new Error('unused') },
          streamAccount: async function* (id) {
            calls.push(`app:${id}`)
            throw new Error('DRIVER_UNAVAILABLE: desktop offline')
          },
          getConfigView: () => ({ enabled: true, active: true }),
          getPoolSnapshot: () => gaSvc.pool.snapshot(),
          getDriverKinds: () => [acc.driverKind],
        },
        runAgyStream: async function* () {
          calls.push('agy')
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: 'Fallback from agy' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      })) {
        if (ch.type === 'text-delta') chunks.push(ch.text)
      }

      assert.deepEqual(calls, ['app:g1', 'agy'])
      assert.equal(chunks.join(''), 'Fallback from agy')
      await gaSvc.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('scopes listAvailableModels strictly to active credential type (OAuth vs Gemini App vs poolWide)', () => {
    const agyModels = [
      { id: 'claude-4.5-sonnet', name: 'Claude 4.5 Sonnet', efforts: ['low', 'high'] },
      { id: 'gemini-3.8-pro', name: 'Gemini 3.8 Pro', efforts: ['low', 'high'] },
    ]
    const fakeCatalog = {
      get: () => ({ source: 'discovered' as const, models: agyModels }),
      getModelsForAccount: () => agyModels,
      getUnion: () => agyModels,
      getAllKnownModels: () => agyModels,
      hasAccountCatalog: () => true,
      ensureAccountCatalog: async () => undefined,
      getAccountCatalog: () => undefined,
    } as never
    const oauthAcc = {
      id: 'acc_1',
      alias: 'OAuth 1',
      dir: '',
      enabled: true,
      createdAt: 1,
      cooldowns: {},
      quotas: { google: { remainingFraction: 0.9, updatedAt: Date.now() } },
    }
    const fakePool = {
      getAccounts: () => [oauthAcc],
      getAccount: (id: string) => (id === 'acc_1' ? oauthAcc : undefined),
      getActiveAccountId: () => 'acc_1',
      peekActiveAccountId: () => 'acc_1',
      getPoolData: () => ({ ...defaultPoolData(), activeAccountIds: { google: 'acc_1' }, accounts: [oauthAcc] }),
    } as never
    const geminiAppPool = {
      version: 1 as const,
      policy: 'manual_order' as const,
      activeAccountId: 'g1',
      manualPinAt: 5000,
      accounts: [{
        id: 'g1',
        alias: 'Win App',
        driverKind: 'local-windows' as const,
        enabled: true,
        totalTasks: 0,
        successfulTasks: 0,
        failedTasks: 0,
        createdAt: 1,
      }],
    }

    // 1. OAuth active -> shows Antigravity models only
    const oauthModels = listAvailableModels({
      catalog: fakeCatalog,
      pool: fakePool,
      geminiApp: { config: { enabled: true, active: false }, pool: geminiAppPool, driverKinds: ['local-windows'] },
      getConfig: () => ({ ...defaultConfig(), poolWideCatalog: false }),
      isEffortUnsupported: () => false,
      warnOnce: () => {},
    })
    assert.deepEqual(oauthModels.map((m) => m.id), ['claude-4.5-sonnet', 'gemini-3.8-pro'])

    // 2. Gemini App active -> shows Gemini App models only
    const appModels = listAvailableModels({
      catalog: fakeCatalog,
      pool: fakePool,
      geminiApp: { config: { enabled: true, active: true }, pool: geminiAppPool, driverKinds: ['local-windows'] },
      getConfig: () => ({ ...defaultConfig(), authMode: 'pool_fallback', poolWideCatalog: false }),
      isEffortUnsupported: () => false,
      warnOnce: () => {},
    })
    assert.deepEqual(appModels.map((m) => m.id), GEMINI_APP_MODEL_LINEUP.map((m) => m.id))

    // 3. poolWideCatalog: true in pool_fallback -> shows unified union
    const wideModels = listAvailableModels({
      catalog: fakeCatalog,
      pool: fakePool,
      geminiApp: { config: { enabled: true, active: false }, pool: geminiAppPool, driverKinds: ['local-windows'] },
      getConfig: () => ({ ...defaultConfig(), authMode: 'pool_fallback', poolWideCatalog: true }),
      isEffortUnsupported: () => false,
      warnOnce: () => {},
    })
    assert.ok(wideModels.some((m) => m.id === 'claude-4.5-sonnet'))
    assert.ok(wideModels.some((m) => m.id === 'gemini-helium'))
  })

  it('renders GeminiAppCard inside unified credentialOrder and avoids duplicate disconnected text', async () => {
    const t = makeTranslator(zh)
    const appAcc = {
      id: 'g1',
      alias: 'Win Desktop',
      driverKind: 'local-windows' as const,
      enabled: true,
      totalTasks: 0,
      successfulTasks: 0,
      failedTasks: 0,
      createdAt: 1,
    }
    const ctrl: GeminiAppPoolController = {
      data: {
        ok: true,
        enabled: true,
        active: false,
        defaultDriverKind: 'local-windows',
        capabilities: {
          platform: 'win32',
          driverKind: 'local-windows',
          taskMode: false,
          connectedFolders: false,
          backgroundDelivery: false,
          multiAccountMode: 'single',
          maxConcurrentTasks: 4,
          supportsDynamicProxy: true,
        },
        pool: { version: 1, policy: 'manual_order', activeAccountId: 'g1', accounts: [appAcc] },
      },
      busy: null,
      refresh: async () => {},
      addAccount: async () => true,
      setEnabled: async () => true,
      setPolicy: async () => true,
      setActiveAccount: async () => true,
      toggleAccountEnabled: async () => true,
      removeAccount: async () => true,
      setAccountProxy: async () => true,
      clearCooldown: async () => true,
      reorderAccounts: async () => true,
    }

    // Card with no diagnosticError should render 未连接桌面端 once (not twice)
    const cardHtml = renderToStaticMarkup(createElement(GeminiAppCard, {
      t,
      acc: appAcc,
      unifiedIndex: 0,
      unifiedTotal: 2,
      appIndex: 0,
      appTotal: 1,
      isActive: false,
      channelEnabled: true,
      capabilities: ctrl.data!.capabilities!,
      busy: null,
      onSetActive: async () => {},
      onToggleEnabled: async () => {},
      onClearCooldown: async () => {},
      onMoveUnified: async () => {},
      onRemove: async () => {},
      onSaveProxy: async () => true,
    }))
    const matches = cardHtml.match(new RegExp(zh['geminiApp.statusDisconnected'], 'g')) ?? []
    assert.equal(matches.length, 1, 'disconnected status label appears once, not duplicated')

    // AccountsPanel places GeminiAppCard before OAuth when credentialOrder puts it first
    const oauthAcc = {
      id: 'acc_1',
      alias: 'OAuth First',
      dir: '',
      enabled: true,
      createdAt: 1,
      cooldowns: {},
      quotas: { google: { remainingFraction: 0.9, updatedAt: Date.now() } },
    }
    const moved: Array<[string, number]> = []
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
    const prevDoc = (globalThis as any).document
    const prevWin = (globalThis as any).window
    const prevAct = (globalThis as any).IS_REACT_ACT_ENVIRONMENT
    ;(globalThis as any).document = dom.window.document
    ;(globalThis as any).window = dom.window
    ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
    const container = dom.window.document.createElement('div')
    dom.window.document.body.appendChild(container)
    const root = ReactDOMClient.createRoot(container)
    try {
      await testUtils.act(async () => {
        root.render(createElement(AccountsPanel, {
          t,
          pool: { ...defaultPoolData(), accounts: [oauthAcc] },
          accounts: [oauthAcc],
          loadingAction: null,
          proxyInputs: {},
          setProxyInputs: () => {},
          editingProxyId: null,
          setEditingProxyId: () => {},
          aliasInputs: {},
          setAliasInputs: () => {},
          editingAliasId: null,
          setEditingAliasId: () => {},
          expandedModels: {},
          toggleExpand: () => {},
          authMode: 'pool_fallback',
          poolSelectionPolicy: 'manual_order',
          credentialOrder: [geminiAppAccountId('g1'), 'acc_1'],
          geminiApp: ctrl,
          handlers: { moveCredential: async (tok: string, delta: number) => { moved.push([tok, delta]) } } as never,
        }))
      })
      const aliases = Array.from(container.querySelectorAll('.agy-card-alias')).map((el: any) => (el.textContent ?? '').trim())
      assert.deepEqual(aliases, ['Win Desktop', 'OAuth First'])

      const moreBtns = Array.from(container.querySelectorAll(`button[aria-label="${zh['account.moreActions']}"]`)) as any[]
      assert.equal(moreBtns.length, 2)
      await testUtils.act(async () => { moreBtns[0]!.click() })
      const moveDownBtn = container.querySelector(`button[aria-label="${zh['account.moveDown']}"]`) as any
      assert.ok(moveDownBtn, 'unified moveDown shown even with 1 Gemini App + 1 OAuth')
      await testUtils.act(async () => { moveDownBtn.click() })
      assert.deepEqual(moved, [['gemini_app:g1', 1]])
    } finally {
      await testUtils.act(async () => { root.unmount() })
      ;(globalThis as any).document = prevDoc
      ;(globalThis as any).window = prevWin
      ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = prevAct
      dom.window.close()
    }
  })

  it('keeps DSH provider registration singular and flips catalog cleanly on OAuth cooldown failover', () => {
    const now = Date.now()
    const registered = new Map<string, { name: string }>()
    const fakeCtx = {
      llm: {
        registerAdapter(providers: string[], adapter: { providerInfo(p: string): { id: string; name: string } }) {
          let owned = new Set<string>()
          const apply = (next: string[]) => {
            for (const p of owned) registered.delete(p)
            owned = new Set(next)
            for (const p of next) registered.set(p, { name: adapter.providerInfo(p).name })
          }
          apply(providers)
          return { replace: apply, dispose: () => apply([]) }
        },
      },
    }

    let agyProviderName = 'Antigravity (agy CLI)'
    const sync = createAdapterSync(fakeCtx as never, {
      getConfig: () => ({ ...defaultConfig(), enabled: true }),
      log: () => {},
      adapter: { providerInfo: (id: string) => ({ id, name: agyProviderName }) },
      geminiApp: {
        getConfig: () => ({ enabled: true, active: false }),
        adapter: { providerInfo: (id: string) => ({ id, name: 'Gemini App (Task Mode)' }) },
      },
    } as never)

    sync()
    assert.deepEqual([...registered.keys()], ['antigravity'], 'never registers a duplicate gemini-app provider while antigravity is enabled')
    assert.equal(registered.get('antigravity')?.name, 'Antigravity (agy CLI)')

    agyProviderName = 'Gemini App (Task Mode)'
    sync()
    assert.deepEqual([...registered.keys()], ['antigravity'])
    assert.equal(registered.get('antigravity')?.name, 'Gemini App (Task Mode)')

    // When pinned OAuth account cools down in pool_fallback + manual_order,
    // model resolution shifts to gemini_app and never shows AGY-only models.
    const coolingOAuth = {
      id: 'acc_q98',
      alias: 'q98',
      dir: '',
      enabled: true,
      createdAt: 1,
      cooldowns: { google: { cooldownUntil: now + 60_000, reason: 'quota', consecutiveFailures: 1, recordedAt: now } },
      quotas: { google: { remainingFraction: 0, updatedAt: now } },
    }
    const poolData = {
      ...defaultPoolData(),
      accounts: [coolingOAuth],
      activeAccountIds: { google: 'acc_q98' },
      manualPinAt: now - 10_000,
    }
    const appPool = {
      version: 1 as const,
      policy: 'manual_order' as const,
      activeAccountId: 'g1',
      accounts: [{
        id: 'g1',
        alias: 'Win App',
        driverKind: 'local-windows' as const,
        enabled: true,
        totalTasks: 0,
        successfulTasks: 0,
        failedTasks: 0,
        createdAt: 1,
      }],
    }
    const cfg = {
      ...defaultConfig(),
      authMode: 'pool_fallback' as const,
      poolSelectionPolicy: 'manual_order' as const,
      poolWideCatalog: false,
      selectedModels: ['claude-opus-5-5'], // OAuth-only whitelist must not blank Gemini App picker
      credentialOrder: ['acc_q98', geminiAppAccountId('g1')],
    }
    const deps = {
      catalog: {
        get: () => ({ models: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5', efforts: [] }], source: 'discovered', fetchedAt: now }),
        getUnion: () => [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5', efforts: [] }],
        getModelsForAccount: () => [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5', efforts: [] }],
      } as never,
      pool: {
        getAccounts: () => [coolingOAuth],
        getPoolData: () => poolData,
        getAccount: (id: string) => (id === 'acc_q98' ? coolingOAuth : undefined),
        peekActiveAccountId: () => 'acc_q98',
        getActiveAccountId: () => 'acc_q98',
      } as never,
      geminiApp: {
        config: { enabled: true, active: false },
        pool: appPool,
        driverKinds: ['local-windows' as const],
      },
      getConfig: () => cfg,
      isEffortUnsupported: () => false,
      warnOnce: () => {},
    }
    assert.equal(resolveActiveCredentialKind(deps, { enabledOAuths: [coolingOAuth], activeAcc: coolingOAuth, poolData }), 'gemini_app')
    const picked = listAvailableModels(deps).map((m) => m.id)
    assert.deepEqual(picked, GEMINI_APP_MODEL_LINEUP.map((m) => m.id))
  })

  it('auto-isolates 2nd local-windows Gemini App account into a managed profileDir and cleans up on remove', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gapp-multi-profile-'))
    try {
      const svc = new GeminiAppHostService({ baseDir: dir, resolveWorkdir: () => dir })
      const first = svc.addAccount({ alias: 'Win Main', driverKind: 'local-windows', email: 'one@example.com' })
      assert.equal(first.profileDir, undefined, 'first local-windows account binds default instance by default')
      assert.equal(svc.hasDefaultLocalWindowsAccount(), true)

      const second = svc.addAccount({ alias: 'Win Second', driverKind: 'local-windows' })
      assert.ok(second.profileDir && second.profileDir.includes('profiles'), 'second local-windows account auto-gets isolated profileDir')
      assert.equal(existsSync(second.profileDir!), true, 'isolated profile directory is created on disk')
      assert.equal(svc.isAccountKnownSignedOut(second.id), true, 'new isolated profile starts fail-closed signed out')
      const pub = svc.publicStatus()
      assert.equal(pub.accountCapabilities?.[second.id]?.signedIn, false, 'public status seeds signedIn:false for new isolated profile')

      assert.equal(svc.removeAccount(second.id), true)
      assert.equal(existsSync(second.profileDir!), false, 'managed isolated profileDir is cleaned up on account removal')
      assert.equal(svc.publicStatus().accountCapabilities?.[second.id], undefined, 'removed account capability entry is cleared')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('stores fail-closed capabilities when probing an isolated profile throws and skips signed-out accounts during routing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gapp-probe-fail-'))
    try {
      const svc = new GeminiAppHostService({ baseDir: dir, resolveWorkdir: () => dir, platform: 'win32' })
      svc.updateConfig({ enabled: true, active: true })
      svc.drivers.register('local-windows', () => ({
        kind: 'local-windows',
        probeCapabilities: async () => ({
          platform: 'win32', driverKind: 'local-windows', taskMode: true, connectedFolders: true,
          backgroundDelivery: true, multiAccountMode: 'multi-profile', maxConcurrentTasks: 15,
          supportsDynamicProxy: true, appRunning: true, signedIn: true,
        }),
        probeAccount: async (acc) => {
          if (acc.profileDir) throw new Error('UIA timeout')
          return {
            platform: 'win32', driverKind: 'local-windows', taskMode: true, connectedFolders: true,
            backgroundDelivery: true, multiAccountMode: 'multi-profile', maxConcurrentTasks: 15,
            supportsDynamicProxy: true, appRunning: true, signedIn: true,
          }
        },
        ensureRunning: async () => {},
        getCurrentAccount: async () => null,
        switchAccount: async () => {},
        dispatchTask: async (req) => ({ jobId: req.spec.jobId, startedAt: Date.now() }),
        focusForTakeover: async () => false,
        cancelTask: async () => {},
      }))
      const second = svc.addAccount({ alias: 'Isolated Fail', driverKind: 'local-windows', isolatedProfile: true })
      await svc.probeCapabilities()
      assert.equal(svc.isAccountKnownSignedOut(second.id), true)
      assert.equal(svc.publicStatus().accountCapabilities?.[second.id]?.signedIn, false)
      assert.match(svc.publicStatus().accountCapabilities?.[second.id]?.diagnosticError ?? '', /UIA timeout/)
      assert.equal(svc.canServeAgyModel({ model: 'gemini-4-neon', purpose: 'chat' }), false, 'only unsigned isolated account exists')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
