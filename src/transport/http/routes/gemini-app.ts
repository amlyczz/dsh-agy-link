// HTTP control-plane routes for the Gemini App (Task Mode) peer channel.
// Mounted at /plugins/agy-link/gemini-app/* with the same auth/origin guards
// as all other plugin routes.

import type { HostServices } from '../../../host/services.ts'
import type { GeminiAppDriverKind, GeminiAppPoolPolicy } from '../../../common/gemini-app-types.ts'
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
    if (forceProbe || svc.publicStatus().capabilities === null) {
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
    const detectedEmail = manualEmail ? undefined : await svc.detectCurrentEmail(rawKind as GeminiAppDriverKind)
    const email = manualEmail ?? detectedEmail
    const rawAlias = typeof body.alias === 'string' ? body.alias.trim() : ''
    const alias = rawAlias || email || `Gemini App ${svc.publicStatus().pool.accounts.length + 1}`
    const workerEndpoint = typeof body.workerEndpoint === 'string' && body.workerEndpoint.trim()
      ? body.workerEndpoint.trim()
      : undefined
    const profileDir = typeof body.profileDir === 'string' && body.profileDir.trim()
      ? body.profileDir.trim()
      : undefined
    const wasEmpty = svc.pool.getAccounts().length === 0
    const account = svc.addAccount({
      alias,
      driverKind: rawKind as GeminiAppDriverKind,
      ...(email ? { email } : {}),
      ...(rawProxy ? { proxyUrl: rawProxy } : {}),
      ...(workerEndpoint ? { workerEndpoint } : {}),
      ...(profileDir ? { profileDir } : {}),
    })
    if (wasEmpty && !svc.getConfig().enabled) {
      svc.updateConfig({ enabled: true })
      services.onConfigWritten('geminiApp', svc.getConfig())
    }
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
    const ok = id !== '' && svc.setActiveAccount(id)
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
    svc.reorderAccounts(ids)
    sendJson(res as RawRes, 200, { ok: true, ...svc.publicStatus() })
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
  ]
  for (const [sub, fn] of routes) {
    reg({
      kind: 'exact',
      path: `/plugins/agy-link/gemini-app${sub}`,
      handler: (req, res) => fn(services, req, res),
    })
  }
}
