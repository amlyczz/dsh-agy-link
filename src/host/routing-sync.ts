// Synchronize host runtime caches, ACP pool eviction, and live waterfall waiters
// when routing-relevant config keys change.
import { extractKeyIdsFromUnified, extractOAuthIdsFromUnified } from '../common/credential-order.ts'
import { GEMINI_KEY_ACCOUNT_ID, LLM_GATEWAY_ACCOUNT_ID } from '../common/pool-types.ts'
import { ensureGatewayHome } from './gateway-store.ts'
import { ensureGeminiKeyHome } from './gemini-key-store.ts'
import type { HostServices } from './services.ts'

/** Apply side effects when a routing-related configuration key is written. */
export function handleRoutingConfigChange(services: HostServices, key: string, value: unknown): void {
  if (key === 'poolSelectionPolicy') {
    services.pool.resetActivePointersForPolicyChange?.()
    services.geminiKeys?.clearActivePin?.()
    services.notifyPicker()
    services.routingBus?.notify()
    return
  }
  if (key === 'credentialOrder') {
    if (Array.isArray(value)) {
      const tokens = value.filter((x): x is string => typeof x === 'string')
      const oauthIds = extractOAuthIdsFromUnified(tokens, new Set(services.pool.getAccounts().map((a) => a.id)))
      if (oauthIds.length > 0) services.pool.reorderAccounts?.(oauthIds)
      if (services.geminiKeys) {
        const keyIds = extractKeyIdsFromUnified(tokens, new Set(services.geminiKeys.getPool().keys.map((k) => k.id)))
        if (keyIds.length > 0) services.geminiKeys.reorderKeys?.(keyIds)
      }
    }
    services.pool.resetActivePointersForPolicyChange?.()
    services.geminiKeys?.clearActivePin?.()
    services.notifyPicker()
    services.routingBus?.notify()
    return
  }
  if (key === 'authMode') {
    if (value === 'gemini_api_key' || value === 'pool_fallback') {
      ensureGeminiKeyHome()
      if (value === 'gemini_api_key') {
        void services.catalog?.forceRefreshAndNotify?.(GEMINI_KEY_ACCOUNT_ID).catch(() => undefined)
      }
    } else if (value === 'llm_gateway' || value === 'gateway_fallback') {
      ensureGatewayHome()
      void services.catalog?.forceRefreshAndNotify?.(LLM_GATEWAY_ACCOUNT_ID).catch(() => undefined)
    } else if (value === 'google_pool') {
      services.acpPool?.evictGeminiKeys?.(false)
      services.acpPool?.evictAccount?.(LLM_GATEWAY_ACCOUNT_ID, false)
    }
    services.notifyPicker()
    services.routingBus?.notify()
    return
  }
  if (key === 'gatewayUrl' || key === 'gatewayWireProtocol' || key === 'gatewayModels' || key === 'gatewayProxyUrl') {
    services.acpPool?.evictAccount?.(LLM_GATEWAY_ACCOUNT_ID, false)
    void services.catalog?.forceRefreshAndNotify?.(LLM_GATEWAY_ACCOUNT_ID).catch(() => undefined)
    services.notifyPicker()
    services.routingBus?.notify()
    return
  }
  if (key === 'geminiBaseUrl') {
    services.acpPool?.evictGeminiKeys?.(false)
    services.routingBus?.notify()
    return
  }
  if (key === 'mcpEagerTools') {
    services.bridgeState?.bridge?.noteToolsChanged()
    return
  }
  if (key === 'lowQuotaCooldown') {
    services.notifyPicker()
    services.routingBus?.notify()
    return
  }
  if (
    key === 'poolFallbackOrder' ||
    key === 'useG1Credits' ||
    key === 'poolResetWaitMs' ||
    key === 'autoFallbackModel' ||
    key === 'proxyUrl'
  ) {
    services.routingBus?.notify()
  }
}
