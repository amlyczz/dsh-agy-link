// HTTP handler for POST /plugins/agy-link/config/gateway to configure, toggle,
// or clear cooldown on the Internal LLM Gateway (`AGY_LLM_GATEWAY_*`) without
// ever echoing raw secrets.
import { asAuthMode } from '../../../common/config-coercers.ts'
import { LLM_GATEWAY_ACCOUNT_ID } from '../../../common/pool-types.ts'
import { maskHttpUrl, maskProxyUrl, validateHttpBaseUrl, validateProxyUrl } from '../../../common/proxy-validate.ts'
import { ensureGatewayHome } from '../../../host/gateway-store.ts'
import type { HostServices } from '../../../host/services.ts'
import { methodOf, readBody, runRoute, sendJson, type RawRes } from '../respond.ts'

function validateGatewayPayload(body: Record<string, unknown>): string | null {
  if (body.authMode !== undefined && asAuthMode(body.authMode) === undefined) {
    return 'authMode must be google_pool, pool_fallback, gemini_api_key, llm_gateway, or gateway_fallback'
  }
  if (body.url !== undefined) {
    if (typeof body.url !== 'string') return 'url must be a single-line string'
    const err = validateHttpBaseUrl(body.url, 'url')
    if (err !== null) return err
  }
  if (body.proxyUrl !== undefined) {
    if (typeof body.proxyUrl !== 'string') return 'proxyUrl must be a single-line string'
    const err = validateProxyUrl(body.proxyUrl)
    if (err !== null) return err
  }
  for (const field of ['alias', 'apiKey', 'wireProtocol', 'models'] as const) {
    if (body[field] !== undefined && (typeof body[field] !== 'string' || /[\r\n\0]/.test(body[field] as string))) {
      return `${field} must be a single-line string`
    }
  }
  return null
}

function applyGatewaySaveFields(services: HostServices, body: Record<string, unknown>): void {
  const { getConfig, setOverride, onConfigWritten, gateway } = services
  const cfg = getConfig()
  const resolvedCur = gateway.resolveConfig(cfg)
  let endpointMutated = false
  if (typeof body.alias === 'string' && body.alias.trim() !== '') {
    gateway.setAlias(body.alias)
  }
  if (typeof body.url === 'string') {
    const maskedCur = resolvedCur.url ? maskHttpUrl(resolvedCur.url) : undefined
    const preserveMasked = maskedCur !== undefined && body.url.trim() === maskedCur
    if (!preserveMasked) {
      const clean = body.url.trim()
      if (clean !== cfg.gatewayUrl) endpointMutated = true
      setOverride('gatewayUrl', clean)
      onConfigWritten?.('gatewayUrl', clean)
    }
  }
  if (typeof body.wireProtocol === 'string') {
    const clean = body.wireProtocol.trim()
    if (clean !== cfg.gatewayWireProtocol) endpointMutated = true
    setOverride('gatewayWireProtocol', clean)
    onConfigWritten?.('gatewayWireProtocol', clean)
  }
  if (typeof body.models === 'string') {
    const clean = body.models.trim()
    if (clean !== cfg.gatewayModels) endpointMutated = true
    setOverride('gatewayModels', clean)
    onConfigWritten?.('gatewayModels', clean)
  }
  if (typeof body.proxyUrl === 'string') {
    const maskedCur = resolvedCur.proxyUrl ? maskProxyUrl(resolvedCur.proxyUrl) : undefined
    const preserveMasked = maskedCur !== undefined && body.proxyUrl.trim() === maskedCur
    if (!preserveMasked) {
      const clean = body.proxyUrl.trim()
      setOverride('gatewayProxyUrl', clean)
      onConfigWritten?.('gatewayProxyUrl', clean)
    }
  }
  const nextEffectiveUrl = gateway.resolveConfig(getConfig()).url
  if (endpointMutated) {
    gateway.onEndpointConfigChanged(nextEffectiveUrl)
  }
  if (body.clearApiKey === true) {
    gateway.clearApiKey()
  } else if (typeof body.apiKey === 'string' && body.apiKey.trim() !== '') {
    gateway.setApiKey(body.apiKey, nextEffectiveUrl)
  }
  if (typeof body.enabled === 'boolean') {
    gateway.setEnabled(body.enabled)
  }
}

export function handleGatewayConfig(services: HostServices, req: unknown, res: unknown): void {
  const { getConfig, setOverride, onConfigWritten, notifyPicker, acpPool, catalog, gateway, routingBus } = services
  runRoute(res, async () => {
    if (methodOf(req) !== 'POST') {
      sendJson(res as RawRes, 405, { error: 'POST only' })
      return
    }
    if (!gateway) {
      sendJson(res as RawRes, 501, { ok: false, error: 'Gateway manager unavailable' })
      return
    }
    const body = await readBody(req)
    const err = validateGatewayPayload(body)
    if (err !== null) {
      sendJson(res as RawRes, 400, { ok: false, error: err })
      return
    }
    const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : 'save'
    if (action === 'clear-cooldown') {
      gateway.clearCooldown()
    } else if (action === 'enable') {
      if (typeof body.enabled !== 'boolean') {
        sendJson(res as RawRes, 400, { ok: false, error: 'boolean enabled is required' })
        return
      }
      gateway.setEnabled(body.enabled)
    } else if (action === 'clear') {
      gateway.clearApiKey()
      gateway.clearCooldown()
      for (const k of ['gatewayUrl', 'gatewayWireProtocol', 'gatewayModels', 'gatewayProxyUrl'] as const) {
        setOverride(k, '')
        onConfigWritten?.(k, '')
      }
    } else if (action === 'save' || action === '') {
      applyGatewaySaveFields(services, body)
    } else {
      sendJson(res as RawRes, 400, { ok: false, error: `unknown gateway action: ${action}` })
      return
    }

    const nextMode = asAuthMode(body.authMode)
    if (nextMode !== undefined) {
      if (nextMode === 'llm_gateway' || nextMode === 'gateway_fallback') ensureGatewayHome()
      setOverride('authMode', nextMode)
      onConfigWritten?.('authMode', nextMode)
    }

    const cfg = getConfig()
    const summary = gateway.getPublicView(cfg)
    if (action === 'save' || action === 'clear' || action === '') {
      acpPool?.evictAccount?.(LLM_GATEWAY_ACCOUNT_ID, false)
    }
    if (summary.configured && summary.enabled && (action === 'save' || action === 'enable' || action === 'clear-cooldown')) {
      ensureGatewayHome()
      void catalog?.forceRefreshAndNotify?.(LLM_GATEWAY_ACCOUNT_ID).catch(() => undefined)
    }
    notifyPicker()
    routingBus?.notify()
    sendJson(res as RawRes, 200, {
      ok: true,
      authMode: cfg.authMode,
      llmGateway: summary,
    })
  })
}
