// HTTP contract tests for /plugins/agy-link/gemini-app/* control-plane routes.

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { GeminiAppHostService } from '../../src/host/gemini-app-service.ts'
import { fakeReq, setup } from './http-contract-helpers.ts'

function createTestSetup() {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-app-http-'))
  const configWrites: Array<[string, unknown]> = []
  const geminiApp = new GeminiAppHostService({
    baseDir: dir,
    resolveWorkdir: () => dir,
  })
  const s = setup({
    geminiApp,
    onConfigWritten: (k: string, v: unknown) => {
      configWrites.push([k, v])
    },
  })
  return {
    ...s,
    geminiApp,
    configWrites,
    cleanup: () => {
      void geminiApp.dispose()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

describe('HTTP contract: /plugins/agy-link/gemini-app/*', () => {
  it('returns 503 when geminiApp service is unavailable', async () => {
    const s = setup({ geminiApp: undefined })
    const res = await s.call('/plugins/agy-link/gemini-app/status', fakeReq('GET'))
    assert.equal(res.status(), 503)
    assert.equal((res.json() as { ok: boolean }).ok, false)
  })

  it('returns status and updates config with onConfigWritten notification', async (t) => {
    const ctx = createTestSetup()
    t.after(ctx.cleanup)

    const statusRes = await ctx.call('/plugins/agy-link/gemini-app/status', fakeReq('GET'))
    assert.equal(statusRes.status(), 200)
    const initial = statusRes.json() as { ok: boolean; enabled: boolean; pool: { accounts: unknown[] } }
    assert.equal(initial.ok, true)
    assert.equal(initial.enabled, false)
    assert.deepEqual(initial.pool.accounts, [])

    const reprobeRes = await ctx.call(
      '/plugins/agy-link/gemini-app/status',
      fakeReq('GET', '/plugins/agy-link/gemini-app/status?probe=1'),
    )
    assert.equal(reprobeRes.status(), 200)
    assert.equal((reprobeRes.json() as { ok: boolean }).ok, true)

    const cfgRes = await ctx.call(
      '/plugins/agy-link/gemini-app/config',
      fakeReq('POST', '/', { enabled: true, poolPolicy: 'least_recently_used', maxConcurrentPerAccount: 6 }),
    )
    assert.equal(cfgRes.status(), 200)
    const updated = cfgRes.json() as {
      ok: boolean
      enabled: boolean
      config: { poolPolicy: string; maxConcurrentPerAccount: number }
    }
    assert.equal(updated.ok, true)
    assert.equal(updated.enabled, true)
    assert.equal(updated.config.poolPolicy, 'least_recently_used')
    assert.equal(updated.config.maxConcurrentPerAccount, 6)
    assert.equal(ctx.configWrites.length, 1)
    assert.equal(ctx.configWrites[0]![0], 'geminiApp')
  })

  it('manages account lifecycle: add, optional alias & email auto-detect, proxy masking, enable, set-active, clear-cooldown, reorder, remove', async (t) => {
    const ctx = createTestSetup()
    t.after(ctx.cleanup)

    // Mock active driver email auto-detection when email & alias are omitted
    const detectedDriverKind = ctx.geminiApp.publicStatus().defaultDriverKind
    const origResolve = ctx.geminiApp.drivers.resolve.bind(ctx.geminiApp.drivers)
    ctx.geminiApp.drivers.resolve = ((kind) => {
      const drv = origResolve(kind)
      if (kind === detectedDriverKind) {
        return {
          ...drv,
          getCurrentAccount: async () => ({ email: 'auto-detected@gmail.com' }),
        }
      }
      return drv
    }) as typeof ctx.geminiApp.drivers.resolve

    // Invalid proxy URL rejected with 400
    const badProxy = await ctx.call(
      '/plugins/agy-link/gemini-app/accounts/add',
      fakeReq('POST', '/', { alias: 'A', proxyUrl: 'ftp://invalid.local:21' }),
    )
    assert.equal(badProxy.status(), 400)

    // Omitting alias & email auto-detects email + derives alias + auto-detects host platform
    const addAuto = await ctx.call(
      '/plugins/agy-link/gemini-app/accounts/add',
      fakeReq('POST', '/', {}),
    )
    assert.equal(addAuto.status(), 200)
    const autoAcc = (addAuto.json() as { account: { id: string; alias: string; email?: string } }).account
    assert.equal(autoAcc.email, 'auto-detected@gmail.com')
    assert.equal(autoAcc.alias, 'auto-detected@gmail.com')
    await ctx.call('/plugins/agy-link/gemini-app/accounts/remove', fakeReq('POST', '/', { id: autoAcc.id }))

    // Add account without driverKind (or blank driverKind) auto-detects host platform
    const add1 = await ctx.call(
      '/plugins/agy-link/gemini-app/accounts/add',
      fakeReq('POST', '/', {
        alias: 'Work',
        email: 'work@example.com',
        driverKind: '',
        proxyUrl: 'http://user:secretpass@proxy-work.local:7890',
      }),
    )
    assert.equal(add1.status(), 200)
    const acc1Body = add1.json() as {
      enabled: boolean
      defaultDriverKind: string
      account: { id: string; driverKind: string; proxyUrl?: string }
    }
    const acc1 = acc1Body.account
    assert.equal(acc1Body.enabled, true, 'adding first Gemini App account auto-enables channel')
    assert.equal(acc1.driverKind, acc1Body.defaultDriverKind)
    assert.ok(acc1.id.startsWith('gapp_'))
    assert.ok(acc1.proxyUrl && !acc1.proxyUrl.includes('secretpass'))

    const add2 = await ctx.call(
      '/plugins/agy-link/gemini-app/accounts/add',
      fakeReq('POST', '/', {
        alias: 'RemoteVM',
        driverKind: 'remote-worker',
        workerEndpoint: 'https://vm-node.local:8787',
      }),
    )
    assert.equal(add2.status(), 200)
    const acc2 = (add2.json() as { account: { id: string } }).account

    // Set active
    const setActive = await ctx.call(
      '/plugins/agy-link/gemini-app/accounts/set-active',
      fakeReq('POST', '/', { id: acc2.id }),
    )
    assert.equal(setActive.status(), 200)
    assert.equal((setActive.json() as { pool: { activeAccountId: string } }).pool.activeAccountId, acc2.id)

    // Update proxy
    const proxyRes = await ctx.call(
      '/plugins/agy-link/gemini-app/accounts/proxy',
      fakeReq('POST', '/', { id: acc2.id, proxyUrl: 'socks5://proxy-vm.local:1080' }),
    )
    assert.equal(proxyRes.status(), 200)

    // Disable & re-enable
    const disableRes = await ctx.call(
      '/plugins/agy-link/gemini-app/accounts/enable',
      fakeReq('POST', '/', { id: acc1.id, enabled: false }),
    )
    assert.equal(disableRes.status(), 200)
    const enableRes = await ctx.call(
      '/plugins/agy-link/gemini-app/accounts/enable',
      fakeReq('POST', '/', { id: acc1.id, enabled: true }),
    )
    assert.equal(enableRes.status(), 200)

    // Cooldown & clear-cooldown
    ctx.geminiApp.pool.recordFault(acc1.id, {
      scope: 'account',
      code: 'QUOTA_EXHAUSTED',
      message: 'rate limit',
      retryable: true,
      rotateAccount: true,
      retryAfterMs: 60_000,
    })
    const clearRes = await ctx.call(
      '/plugins/agy-link/gemini-app/accounts/clear-cooldown',
      fakeReq('POST', '/', { id: acc1.id }),
    )
    assert.equal(clearRes.status(), 200)
    assert.equal(ctx.geminiApp.pool.getAccount(acc1.id)?.cooldownUntil, undefined)

    // Reorder
    const reorderRes = await ctx.call(
      '/plugins/agy-link/gemini-app/accounts/reorder',
      fakeReq('POST', '/', { ids: [acc2.id, acc1.id] }),
    )
    assert.equal(reorderRes.status(), 200)
    const ordered = (reorderRes.json() as { pool: { accounts: Array<{ id: string }> } }).pool.accounts.map((a) => a.id)
    assert.deepEqual(ordered, [acc2.id, acc1.id])

    // Launch account endpoint
    const mockPlatform = detectedDriverKind === 'local-macos'
      ? 'darwin'
      : detectedDriverKind === 'local-windows'
        ? 'win32'
        : 'linux'
    ctx.geminiApp.drivers.register(detectedDriverKind, () => ({
      kind: detectedDriverKind,
      probeCapabilities: async () => ({
        platform: mockPlatform,
        driverKind: detectedDriverKind,
        taskMode: true,
        connectedFolders: true,
        backgroundDelivery: true,
        multiAccountMode: 'multi-profile',
        maxConcurrentTasks: 15,
        supportsDynamicProxy: true,
      }),
      launchAccount: async () => ({
        platform: mockPlatform,
        driverKind: detectedDriverKind,
        taskMode: true,
        connectedFolders: true,
        backgroundDelivery: true,
        multiAccountMode: 'multi-profile',
        maxConcurrentTasks: 15,
        supportsDynamicProxy: true,
        appRunning: true,
        detectedAccountHint: 'launched@example.com',
      }),
      ensureRunning: async () => undefined,
      getCurrentAccount: async () => null,
      switchAccount: async () => undefined,
      dispatchTask: async (req) => ({ jobId: req.spec.jobId, startedAt: Date.now() }),
    }))
    const launchRes = await ctx.call(
      '/plugins/agy-link/gemini-app/accounts/launch',
      fakeReq('POST', '/', { id: acc1.id }),
    )
    assert.equal(launchRes.status(), 200)
    const launchJson = launchRes.json() as { ok: boolean; accountCapabilities?: Record<string, { appRunning?: boolean }> }
    assert.equal(launchJson.ok, true)
    assert.equal(launchJson.accountCapabilities?.[acc1.id]?.appRunning, true)

    // Remove
    const removeRes = await ctx.call(
      '/plugins/agy-link/gemini-app/accounts/remove',
      fakeReq('POST', '/', { id: acc1.id }),
    )
    assert.equal(removeRes.status(), 200)
    assert.equal(ctx.geminiApp.pool.getAccounts().length, 1)
  })
})
