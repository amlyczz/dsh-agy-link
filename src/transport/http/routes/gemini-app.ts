// HTTP control-plane routes for the Gemini App (Task Mode) peer channel.
// Mounted at /plugins/agy-link/gemini-app/* with the same auth/origin guards
// as all other plugin routes.

import type { HostServices } from '../../../host/services.ts'
import { syncUnifiedOrderForSubset } from '../../../common/credential-order.ts'
import { geminiAppAccountId, type GeminiAppDriverKind, type GeminiAppPoolPolicy } from '../../../common/gemini-app-types.ts'
import { maskProxyUrl, validateProxyUrl } from '../../../common/proxy-validate.ts'
import { methodOf, readBody, runRoute, sendJson, type RawRes, type RouteRegistrar } from '../respond.ts'

const VALID_DRIVER_KINDS: ReadonlySet<string> = new Set<GeminiAppDriverKind>([
  'local-macos',
  'local-windows',
  'remote-worker',
])

function requirePost(req: unknown, res: unknown): boolean {
  if (methodOf(req) !== 'POST') {
    sendJson(res as RawRes, 405, { error: 'POST only' })
    return false
  }
  return true
}

function handleStatus(services: HostServices, req: unknown, res: unknown): void {
  runRoute(res, async () => {
    const svc = services.geminiApp
    if (!svc) {
      sendJson(res as RawRes, 503, { ok: false, error: 'gemini-app service unavailable' })
      return
    }
    const url = typeof (req as { url?: unknown })?.url === 'string' ? (req as { url: string }).url : ''
    const forceProbe = url.includes('probe=1')
    // Return cached status immediately on plain GET /status so UI cards never
    // stall behind a cold PowerShell UIA probe; background ?probe=1 refreshes live state.
    if (forceProbe) {
      await svc.probeCapabilities().catch(() => null)
    }
    sendJson(res as RawRes, 200, { ok: true, ...svc.publicStatus() })
  })
}

function handleConfig(services: HostServices, req: unknown, res: unknown): void {
  runRoute(res, async () => {
    if (!requirePost(req, res)) return
    const svc = services.geminiApp
    if (!svc) {
      sendJson(res as RawRes, 503, { ok: false, error: 'gemini-app service unavailable' })
      return
    }
    const body = await readBody(req)
    const patch: { enabled?: boolean; active?: boolean; poolPolicy?: GeminiAppPoolPolicy; maxConcurrentPerAccount?: number } = {}
    if (typeof body.enabled === 'boolean') patch.enabled = body.enabled
    if (typeof body.active === 'boolean') patch.active = body.active
    if (body.poolPolicy === 'manual_order' || body.poolPolicy === 'least_recently_used') {
      patch.poolPolicy = body.poolPolicy
    }
    if (typeof body.maxConcurrentPerAccount === 'number') {
      patch.maxConcurrentPerAccount = body.maxConcurrentPerAccount
    }
    svc.updateConfig(patch)
    services.onConfigWritten('geminiApp', svc.getConfig())
    services.routingBus?.notify()
    sendJson(res as RawRes, 200, { ok: true, ...svc.publicStatus() })
  })
}

function handleAddAccount(services: HostServices, req: unknown, res: unknown): void {
  runRoute(res, async () => {
    if (!requirePost(req, res)) return
    const svc = services.geminiApp
    if (!svc) {
      sendJson(res as RawRes, 503, { ok: false, error: 'gemini-app service unavailable' })
      return
    }
    const body = await readBody(req)
    const rawKind = typeof body.driverKind === 'string' && body.driverKind.trim() !== ''
      ? body.driverKind.trim()
      : svc.publicStatus().defaultDriverKind
    if (!VALID_DRIVER_KINDS.has(rawKind)) {
      sendJson(res as RawRes, 400, { ok: false, error: `invalid driverKind: ${rawKind}` })
      return
    }
    const rawProxy = typeof body.proxyUrl === 'string' ? body.proxyUrl.trim() : ''
    if (rawProxy) {
      const proxyErr = validateProxyUrl(rawProxy)
      if (proxyErr) {
        sendJson(res as RawRes, 400, { ok: false, error: proxyErr })
        return
      }
    }
    const manualEmail = typeof body.email === 'string' && body.email.trim() ? body.email.trim() : undefined
    const profileDir = typeof body.profileDir === 'string' && body.profileDir.trim()
      ? body.profileDir.trim()
      : undefined
    const isolatedProfile = typeof body.isolatedProfile === 'boolean' ? body.isolatedProfile : undefined
    const willIsolate = rawKind === 'local-windows' && Boolean(
      profileDir || isolatedProfile === true || (isolatedProfile !== false && svc.hasDefaultLocalWindowsAccount()),
    )
    const detectedEmail = (manualEmail || willIsolate) ? undefined : await svc.detectCurrentEmail(rawKind as GeminiAppDriverKind)
    const email = manualEmail ?? detectedEmail
    const rawAlias = typeof body.alias === 'string' ? body.alias.trim() : ''
    const alias = rawAlias || email || `Gemini App ${svc.publicStatus().pool.accounts.length + 1}`
    const workerEndpoint = typeof body.workerEndpoint === 'string' && body.workerEndpoint.trim()
      ? body.workerEndpoint.trim()
      : undefined
    const launchNow = body.launchNow === true
    const account = svc.addAccount({
      alias,
      driverKind: rawKind as GeminiAppDriverKind,
      ...(email ? { email } : {}),
      ...(rawProxy ? { proxyUrl: rawProxy } : {}),
      ...(workerEndpoint ? { workerEndpoint } : {}),
      ...(profileDir ? { profileDir } : {}),
      ...(isolatedProfile !== undefined ? { isolatedProfile } : {}),
    })
    if (!svc.getConfig().enabled) {
      svc.updateConfig({ enabled: true })
      services.onConfigWritten('geminiApp', svc.getConfig())
    }
    if (launchNow) {
      await svc.launchAccount(account.id).catch(() => null)
    }
    services.routingBus?.notify()
    sendJson(res as RawRes, 200, {
      ok: true,
      account: account.proxyUrl ? { ...account, proxyUrl: maskProxyUrl(account.proxyUrl) } : account,
      ...svc.publicStatus(),
    })
  })
}

function handleRemoveAccount(services: HostServices, req: unknown, res: unknown): void {
  runRoute(res, async () => {
    if (!requirePost(req, res)) return
    const svc = services.geminiApp
    if (!svc) {
      sendJson(res as RawRes, 503, { ok: false, error: 'gemini-app service unavailable' })
      return
    }
    const body = await readBody(req)
    const id = typeof body.id === 'string' ? body.id.trim() : ''
    const ok = id !== '' && svc.removeAccount(id)
    if (ok) services.routingBus?.notify()
    sendJson(res as RawRes, ok ? 200 : 404, { ok, ...svc.publicStatus() })
  })
}

function handleEnableAccount(services: HostServices, req: unknown, res: unknown): void {
  runRoute(res, async () => {
    if (!requirePost(req, res)) return
    const svc = services.geminiApp
    if (!svc) {
      sendJson(res as RawRes, 503, { ok: false, error: 'gemini-app service unavailable' })
      return
    }
    const body = await readBody(req)
    const id = typeof body.id === 'string' ? body.id.trim() : ''
    const enabled = typeof body.enabled === 'boolean' ? body.enabled : true
    const ok = id !== '' && svc.setAccountEnabled(id, enabled)
    if (ok) services.routingBus?.notify()
    sendJson(res as RawRes, ok ? 200 : 404, { ok, ...svc.publicStatus() })
  })
}

function handleProxyAccount(services: HostServices, req: unknown, res: unknown): void {
  runRoute(res, async () => {
    if (!requirePost(req, res)) return
    const svc = services.geminiApp
    if (!svc) {
      sendJson(res as RawRes, 503, { ok: false, error: 'gemini-app service unavailable' })
      return
    }
    const body = await readBody(req)
    const id = typeof body.id === 'string' ? body.id.trim() : ''
    const rawProxy = typeof body.proxyUrl === 'string' ? body.proxyUrl.trim() : ''
    if (rawProxy) {
      const proxyErr = validateProxyUrl(rawProxy)
      if (proxyErr) {
        sendJson(res as RawRes, 400, { ok: false, error: proxyErr })
        return
      }
    }
    const ok = id !== '' && svc.setAccountProxy(id, rawProxy || undefined)
    sendJson(res as RawRes, ok ? 200 : 404, { ok, ...svc.publicStatus() })
  })
}

function handleSetActive(services: HostServices, req: unknown, res: unknown): void {
  runRoute(res, async () => {
    if (!requirePost(req, res)) return
    const svc = services.geminiApp
    if (!svc) {
      sendJson(res as RawRes, 503, { ok: false, error: 'gemini-app service unavailable' })
      return
    }
    const body = await readBody(req)
    const id = typeof body.id === 'string' ? body.id.trim() : ''
    if (id && svc.isAccountKnownSignedOut(id)) {
      sendJson(res as RawRes, 400, {
        ok: false,
        error: '该独立实例尚未登录，请先点击「启动登录」完成登录',
        ...svc.publicStatus(),
      })
      return
    }
    const ok = id !== '' && svc.setActiveAccount(id)
    if (ok) services.routingBus?.notify()
    sendJson(res as RawRes, ok ? 200 : 400, { ok, ...svc.publicStatus() })
  })
}

function handleClearCooldown(services: HostServices, req: unknown, res: unknown): void {
  runRoute(res, async () => {
    if (!requirePost(req, res)) return
    const svc = services.geminiApp
    if (!svc) {
      sendJson(res as RawRes, 503, { ok: false, error: 'gemini-app service unavailable' })
      return
    }
    const body = await readBody(req)
    const id = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : undefined
    svc.clearCooldown(id)
    services.routingBus?.notify()
    sendJson(res as RawRes, 200, { ok: true, ...svc.publicStatus() })
  })
}

function handleReorder(services: HostServices, req: unknown, res: unknown): void {
  runRoute(res, async () => {
    if (!requirePost(req, res)) return
    const svc = services.geminiApp
    if (!svc) {
      sendJson(res as RawRes, 503, { ok: false, error: 'gemini-app service unavailable' })
      return
    }
    const body = await readBody(req)
    const ids = Array.isArray(body.ids)
      ? (body.ids as unknown[]).filter((x): x is string => typeof x === 'string')
      : []
    if (svc.reorderAccounts(ids)) {
      const synced = syncUnifiedOrderForSubset(
        services.getConfig().credentialOrder,
        'gemini_app',
        svc.pool.getAccounts().map((a) => geminiAppAccountId(a.id)),
      )
      if (synced !== null) {
        services.setOverride('credentialOrder', synced)
        services.onConfigWritten('credentialOrder', synced)
      }
      services.routingBus?.notify()
    }
    sendJson(res as RawRes, 200, { ok: true, ...svc.publicStatus() })
  })
}

function handleLaunchAccount(services: HostServices, req: unknown, res: unknown): void {
  runRoute(res, async () => {
    if (!requirePost(req, res)) return
    const svc = services.geminiApp
    if (!svc) {
      sendJson(res as RawRes, 503, { ok: false, error: 'gemini-app service unavailable' })
      return
    }
    const body = await readBody(req)
    const id = typeof body.id === 'string' ? body.id.trim() : ''
    if (!id || !svc.pool.getAccount(id)) {
      sendJson(res as RawRes, 404, { ok: false, error: 'account not found', ...svc.publicStatus() })
      return
    }
    try {
      await svc.launchAccount(id)
      services.routingBus?.notify()
      sendJson(res as RawRes, 200, { ok: true, ...svc.publicStatus() })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      sendJson(res as RawRes, 500, { ok: false, error: msg, ...svc.publicStatus() })
    }
  })
}

function handleBackgroundAccount(services: HostServices, req: unknown, res: unknown): void {
  runRoute(res, async () => {
    if (!requirePost(req, res)) return
    const svc = services.geminiApp
    if (!svc) {
      sendJson(res as RawRes, 503, { ok: false, error: 'gemini-app service unavailable' })
      return
    }
    const body = await readBody(req)
    const id = typeof body.id === 'string' ? body.id.trim() : ''
    if (!id || !svc.pool.getAccount(id)) {
      sendJson(res as RawRes, 404, { ok: false, error: 'account not found', ...svc.publicStatus() })
      return
    }
    try {
      await svc.moveAccountToBackground(id)
      services.routingBus?.notify()
      sendJson(res as RawRes, 200, { ok: true, ...svc.publicStatus() })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      sendJson(res as RawRes, 500, { ok: false, error: msg, ...svc.publicStatus() })
    }
  })
}

export function register(reg: RouteRegistrar, services: HostServices): void {
  const routes: Array<[string, (s: HostServices, req: unknown, res: unknown) => void]> = [
    ['/status', handleStatus],
    ['/config', handleConfig],
    ['/accounts/add', handleAddAccount],
    ['/accounts/remove', handleRemoveAccount],
    ['/accounts/enable', handleEnableAccount],
    ['/accounts/proxy', handleProxyAccount],
    ['/accounts/set-active', handleSetActive],
    ['/accounts/clear-cooldown', handleClearCooldown],
    ['/accounts/reorder', handleReorder],
    ['/accounts/launch', handleLaunchAccount],
    ['/accounts/background', handleBackgroundAccount],
  ]
  for (const [sub, fn] of routes) {
    reg({
      kind: 'exact',
      path: `/plugins/agy-link/gemini-app${sub}`,
      handler: (req, res) => fn(services, req, res),
    })
  }
}
