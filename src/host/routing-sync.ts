// Synchronize host runtime caches, ACP pool eviction, and live waterfall waiters
// when routing-relevant config keys change.
import { extractAppIdsFromUnified, extractKeyIdsFromUnified, extractOAuthIdsFromUnified } from '../common/credential-order.ts'
import { GEMINI_KEY_ACCOUNT_ID } from '../common/pool-types.ts'
import { ensureGeminiKeyHome } from './gemini-key-store.ts'
import { quarantineIsolatedKeychain } from './runner.ts'
import type { HostServices } from './services.ts'

/** Apply side effects when a routing-related configuration key is written. */
export function handleRoutingConfigChange(services: HostServices, key: string, value: unknown): void {
  if (key === 'poolSelectionPolicy') {
    services.pool.resetActivePointersForPolicyChange?.()
    services.geminiKeys?.clearActivePin?.()
    services.geminiApp?.clearActive()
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
      if (services.geminiApp) {
        const appIds = extractAppIdsFromUnified(tokens, new Set(services.geminiApp.pool.getAccounts().map((a) => a.id)))
        if (appIds.length > 0) services.geminiApp.reorderAccounts(appIds)
      }
    }
    services.pool.resetActivePointersForPolicyChange?.()
    services.geminiKeys?.clearActivePin?.()
    services.geminiApp?.clearActive()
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
    } else if (value === 'google_pool') {
      services.acpPool?.evictGeminiKeys?.(false)
    }
    services.notifyPicker()
    services.routingBus?.notify()
    return
  }
  if (key === 'geminiBaseUrl') {
    services.acpPool?.evictGeminiKeys?.(false)
    services.routingBus?.notify()
    return
  }
  if (key === 'mcpEagerTools' || key === 'mcpNativeWeb') {
    services.bridgeState?.bridge?.noteToolsChanged()
    return
  }
  if (key === 'lowQuotaCooldown') {
    services.notifyPicker()
    services.routingBus?.notify()
    return
  }
  if (key === 'macFileAuthOnly') {
    if (value === true && process.platform === 'darwin') {
      let quarantined = 0
      for (const acc of services.pool.getAccounts()) {
        if (acc.systemHome) {
          if (acc.enabled) services.pool.setAccountEnabled(acc.id, false)
        } else if (acc.dir) {
          if (quarantineIsolatedKeychain(acc.dir)) quarantined++
        }
      }
      if (quarantined > 0) {
        services.log(`quarantined legacy isolated keychain(s) for ${quarantined} pool account(s) (macFileAuthOnly)`)
      }
      services.notifyPicker()
    }
    return
  }
  if (
    key === 'poolFallbackOrder' ||
    key === 'useG1Credits' ||
    key === 'poolResetWaitMs' ||
    key === 'autoFallbackModel' ||
    key === 'proxyUrl' ||
    key === 'paidMediaFallback'
  ) {
    services.routingBus?.notify()
  }
}
