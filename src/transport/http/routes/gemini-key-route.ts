// HTTP handler for POST /plugins/agy-link/config/gemini-key supporting both
// legacy single-key updates and multi-key pool management without exposing secrets.
import { GEMINI_KEY_ACCOUNT_ID, geminiKeyAccountId } from '../../../common/pool-types.ts'
import { syncUnifiedOrderForSubset } from '../../../common/credential-order.ts'
import { maskHttpUrl, maskProxyUrl, validateHttpBaseUrl, validateProxyUrl } from '../../../common/proxy-validate.ts'
import { buildGeminiKeyPoolView } from '../../../domain/keys/selection.ts'
import { readGeminiKeyPoolSnapshot } from '../../../host/gemini-key-pool.ts'
import {
  clearGeminiApiKey,
  ensureGeminiKeyHome,
  hasGeminiApiKey,
  maskGeminiApiKey,
  writeGeminiApiKey,
} from '../../../host/gemini-key-store.ts'
import type { HostServices } from '../../../host/services.ts'
import { methodOf, readBody, runRoute, sendJson, type RawRes } from '../respond.ts'

function strOpt(val: unknown): string | undefined {
  return typeof val === 'string' ? val : undefined
}

function validateUrlField(label: string, val: unknown): string | null {
  if (val === undefined) return null
  if (typeof val !== 'string') return `${label} must be a single-line string`
  if (label === 'proxyUrl') return validateProxyUrl(val)
  return validateHttpBaseUrl(val, label)
}

function validateKeyFields(body: Record<string, unknown>): string | null {
  if (
    body.authMode !== undefined &&
    body.authMode !== 'google_pool' &&
    body.authMode !== 'pool_fallback' &&
    body.authMode !== 'gemini_api_key'
  ) {
    return 'authMode must be google_pool, pool_fallback, or gemini_api_key'
  }
  const baseErr = validateUrlField('baseUrl', body.baseUrl)
  if (baseErr !== null) return baseErr
  const proxyErr = validateUrlField('proxyUrl', body.proxyUrl)
  if (proxyErr !== null) return proxyErr
  if (body.apiKey !== undefined) {
    if (typeof body.apiKey !== 'string' || /[\r\n\0]/.test(body.apiKey)) {
      return 'apiKey must be a single-line string'
    }
  }
  if (body.alias !== undefined && (typeof body.alias !== 'string' || /[\r\n\0]/.test(body.alias))) {
    return 'alias must be a single-line string'
  }
  return null
}

function applyPoolAction(
  mgr: NonNullable<HostServices['geminiKeys']>,
  action: string,
  body: Record<string, unknown>,
): { status: number; error?: string } {
  const id = typeof body.id === 'string' ? body.id.trim() : ''
  if (action === 'add') {
    const apiKey = strOpt(body.apiKey)?.trim() ?? ''
    if (apiKey === '') return { status: 400, error: 'apiKey is required' }
    mgr.addKey({
      apiKey,
      ...(typeof body.alias === 'string' ? { alias: body.alias } : {}),
      ...(typeof body.baseUrl === 'string' ? { baseUrl: body.baseUrl } : {}),
      ...(typeof body.proxyUrl === 'string' ? { proxyUrl: body.proxyUrl } : {}),
      ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
    })
    return { status: 200 }
  }
  if (action === 'update') {
    if (id === '') return { status: 400, error: 'id is required' }
    const existing = mgr.getKey(id)
    if (!existing) return { status: 404, error: 'key not found' }
    const maskedExistingProxy = existing.proxyUrl ? maskProxyUrl(existing.proxyUrl) : undefined
    const preserveMaskedProxy = typeof body.proxyUrl === 'string' && maskedExistingProxy !== undefined && body.proxyUrl.trim() === maskedExistingProxy
    const maskedExistingBase = existing.baseUrl ? maskHttpUrl(existing.baseUrl) : undefined
    const preserveMaskedBase = typeof body.baseUrl === 'string' && maskedExistingBase !== undefined && body.baseUrl.trim() === maskedExistingBase
    const updated = mgr.updateKey(id, {
      ...(typeof body.apiKey === 'string' ? { apiKey: body.apiKey } : {}),
      ...(typeof body.alias === 'string' ? { alias: body.alias } : {}),
      ...(typeof body.baseUrl === 'string' && !preserveMaskedBase ? { baseUrl: body.baseUrl } : {}),
      ...(typeof body.proxyUrl === 'string' && !preserveMaskedProxy ? { proxyUrl: body.proxyUrl } : {}),
      ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
    })
    return updated ? { status: 200 } : { status: 404, error: 'key not found' }
  }
  if (action === 'remove') {
    if (id === '') return { status: 400, error: 'id is required' }
    return mgr.removeKey(id) ? { status: 200 } : { status: 404, error: 'key not found' }
  }
  if (action === 'enable') {
    if (id === '' || typeof body.enabled !== 'boolean') return { status: 400, error: 'id and boolean enabled are required' }
    return mgr.updateKey(id, { enabled: body.enabled }) ? { status: 200 } : { status: 404, error: 'key not found' }
  }
  if (action === 'set-active') {
    if (id === '') return { status: 400, error: 'id is required' }
    return mgr.setActiveKey(id) ? { status: 200 } : { status: 400, error: 'key not found or ineligible' }
  }
  if (action === 'clear-cooldown') {
    mgr.clearCooldown(id !== '' ? id : undefined)
    return { status: 200 }
  }
  if (action === 'reorder') {
    if (!Array.isArray(body.orderedIds) || !body.orderedIds.every((x) => typeof x === 'string')) {
      return { status: 400, error: 'orderedIds must be an array of strings' }
    }
    mgr.reorderKeys(body.orderedIds)
    return { status: 200 }
  }
  return { status: 400, error: `unknown gemini-key action: ${action}` }
}

function applyLegacyUpdate(services: HostServices, body: Record<string, unknown>): void {
  const { setOverride, onConfigWritten, geminiKeys } = services
  if (body.clear === true) {
    if (geminiKeys) geminiKeys.clearAllKeys()
    else clearGeminiApiKey()
  } else if (typeof body.apiKey === 'string' && body.apiKey.trim() !== '') {
    if (geminiKeys) {
      geminiKeys.addKey({
        id: GEMINI_KEY_ACCOUNT_ID,
        apiKey: body.apiKey,
        ...(typeof body.alias === 'string' ? { alias: body.alias } : {}),
        ...(typeof body.baseUrl === 'string' ? { baseUrl: body.baseUrl } : {}),
        ...(typeof body.proxyUrl === 'string' ? { proxyUrl: body.proxyUrl } : {}),
      })
    } else {
      writeGeminiApiKey(body.apiKey)
      ensureGeminiKeyHome()
    }
  }
  if (typeof body.baseUrl === 'string' && typeof body.action !== 'string') {
    const clean = body.baseUrl.trim()
    setOverride('geminiBaseUrl', clean)
    onConfigWritten?.('geminiBaseUrl', clean)
  }
  if (body.authMode === 'google_pool' || body.authMode === 'pool_fallback' || body.authMode === 'gemini_api_key') {
    if (body.authMode === 'gemini_api_key' || body.authMode === 'pool_fallback') ensureGeminiKeyHome()
    setOverride('authMode', body.authMode)
    onConfigWritten?.('authMode', body.authMode)
  }
}

export function handleGeminiKeyConfig(services: HostServices, req: unknown, res: unknown): void {
  const { getConfig, notifyPicker, acpPool, catalog, geminiKeys, routingBus } = services
  runRoute(res, async () => {
    if (methodOf(req) !== 'POST') {
      sendJson(res as RawRes, 405, { error: 'POST only' })
      return
    }
    const body = await readBody(req)
    const fieldErr = validateKeyFields(body)
    if (fieldErr !== null) {
      sendJson(res as RawRes, 400, { ok: false, error: fieldErr })
      return
    }
    const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : ''
    let evictAll = false
    if (action !== '') {
      if (!geminiKeys) {
        sendJson(res as RawRes, 501, { ok: false, error: 'Multi-key manager unavailable' })
        return
      }
      const outcome = applyPoolAction(geminiKeys, action, body)
      if (outcome.error) {
        sendJson(res as RawRes, outcome.status, { ok: false, error: outcome.error })
        return
      }
      if (action === 'set-active') {
        services.geminiApp?.clearActive()
      }
      if (action === 'reorder' && Array.isArray(body.orderedIds)) {
        const synced = syncUnifiedOrderForSubset(
          getConfig().credentialOrder,
          'gemini_key',
          geminiKeys.getPool().keys.map((k) => geminiKeyAccountId(k.id)),
        )
        if (synced !== null) {
          services.setOverride('credentialOrder', synced)
          services.onConfigWritten?.('credentialOrder', synced)
        }
      }
    } else {
      applyLegacyUpdate(services, body)
      evictAll = !geminiKeys || body.clear === true || typeof body.baseUrl === 'string'
    }

    if (evictAll) {
      if (typeof acpPool?.evictGeminiKeys === 'function') acpPool.evictGeminiKeys(false)
      else acpPool?.evictAccount?.(GEMINI_KEY_ACCOUNT_ID)
    }

    const view = geminiKeys
      ? geminiKeys.getPublicView()
      : buildGeminiKeyPoolView(readGeminiKeyPoolSnapshot(), maskGeminiApiKey)
    const configured = geminiKeys ? geminiKeys.hasConfiguredKey() : hasGeminiApiKey()
    const hasEnabled = geminiKeys ? geminiKeys.hasEnabledKey() : configured
    if (hasEnabled && (action === '' || action === 'add' || action === 'update' || action === 'enable' || action === 'set-active')) {
      const targetKey = view.activeKeyId ?? view.resolvedActiveKeyId ?? view.keys.find((k) => k.enabled)?.id
      const targetId = targetKey ? geminiKeyAccountId(targetKey) : GEMINI_KEY_ACCOUNT_ID
      void catalog?.forceRefreshAndNotify?.(targetId).catch(() => undefined)
    }
    notifyPicker()
    routingBus?.notify()
    const cfg = getConfig()
    const safeBaseUrl = cfg.geminiBaseUrl ? (maskHttpUrl(cfg.geminiBaseUrl) ?? cfg.geminiBaseUrl) : ''
    const activeSummary = view.keys.find((k) => k.id === (view.activeKeyId ?? view.resolvedActiveKeyId)) ?? view.keys[0]
    sendJson(res as RawRes, 200, {
      ok: true,
      authMode: cfg.authMode,
      geminiBaseUrl: safeBaseUrl,
      geminiApiKey: {
        configured: configured || view.keys.length > 0,
        masked: activeSummary?.masked || maskGeminiApiKey(),
        baseUrl: safeBaseUrl,
      },
      geminiKeyPool: view,
    })
  })
}
