// HTTP routes for AI Credits (`useG1Credits` / `/credits`) and Banked Quota Resets (`claimBankedQuotaReset`).
import type { HostServices } from '../../../host/services.ts'
import { maskPoolProxyCredentials } from '../../../common/proxy-validate.ts'
import { methodOf, readBody, runRoute, sendJson, type RawRes, type RouteRegistrar } from '../respond.ts'

function safePoolSnapshot(pool: HostServices['pool'], fallbackProxy?: string) {
  return maskPoolProxyCredentials(fallbackProxy === undefined ? pool.getPoolData() : pool.getPoolData(fallbackProxy))
}

function handlePoolCredits(services: HostServices, req: unknown, res: unknown): void {
  const { getConfig, pool, quota, acpPool, notifyPicker, routingBus } = services
  runRoute(res, async () => {
    if (methodOf(req) !== 'POST') {
      sendJson(res as RawRes, 405, { error: 'POST only' })
      return
    }
    const body = await readBody(req)
    const id = typeof body.id === 'string' ? body.id.trim() : ''
    const acc = id !== '' ? pool.getAccount(id) : undefined
    if (!acc) {
      sendJson(res as RawRes, 404, { ok: false, error: 'account not found', pool: safePoolSnapshot(pool) })
      return
    }
    if ('useG1Credits' in body) {
      if (body.useG1Credits !== null && typeof body.useG1Credits !== 'boolean') {
        sendJson(res as RawRes, 400, { ok: false, error: 'useG1Credits must be a boolean or null' })
        return
      }
      pool.setAccountUseG1Credits(acc.id, body.useG1Credits === null ? undefined : body.useG1Credits)
      acpPool?.evictAccount?.(acc.id)
      notifyPicker?.()
      routingBus?.notify()
    }
    let balance: number | null | undefined
    if (body.refresh === true) {
      balance = await quota.refreshAccountCredits(acc).catch(() => null)
    }
    const fallbackProxy = getConfig().proxyUrl.trim() || undefined
    sendJson(res as RawRes, 200, {
      ok: true,
      ...(balance !== undefined ? { balance } : {}),
      pool: safePoolSnapshot(pool, fallbackProxy),
    })
  })
}

function handlePoolClaimReset(services: HostServices, req: unknown, res: unknown): void {
  const { getConfig, pool, quota, notifyPicker, routingBus } = services
  runRoute(res, async () => {
    if (methodOf(req) !== 'POST') {
      sendJson(res as RawRes, 405, { error: 'POST only' })
      return
    }
    const body = await readBody(req)
    const id = typeof body.id === 'string' ? body.id.trim() : ''
    const resetId = typeof body.resetId === 'string' ? body.resetId.trim() : ''
    const acc = id !== '' ? pool.getAccount(id) : undefined
    if (!acc) {
      sendJson(res as RawRes, 404, { ok: false, error: 'account not found', pool: safePoolSnapshot(pool) })
      return
    }
    if (resetId === '') {
      sendJson(res as RawRes, 400, { ok: false, error: 'resetId is required' })
      return
    }
    const result = await quota.claimBankedReset(acc, resetId)
    if (result.ok) {
      notifyPicker?.()
      routingBus?.notify()
    }
    const fallbackProxy = getConfig().proxyUrl.trim() || undefined
    sendJson(res as RawRes, result.ok ? 200 : 400, {
      ok: result.ok,
      ...(result.error ? { error: result.error } : {}),
      pool: safePoolSnapshot(pool, fallbackProxy),
    })
  })
}

export function register(reg: RouteRegistrar, services: HostServices): void {
  reg({ kind: 'exact', path: '/plugins/agy-link/pool/credits', handler: (req, res) => handlePoolCredits(services, req, res) })
  reg({ kind: 'exact', path: '/plugins/agy-link/pool/claim-reset', handler: (req, res) => handlePoolClaimReset(services, req, res) })
}
