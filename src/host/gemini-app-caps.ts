// Pure helpers for GeminiAppHostService to keep the host service composition
// lean and comfortably within the module line budget.

import type {
  DriverCapabilities,
  GeminiAppConfig,
  GeminiAppDriverKind,
  GeminiAppPoolData,
} from '../common/gemini-app-types.ts'
import { maskProxyUrl } from '../common/proxy-validate.ts'
import { GeminiDriverRegistry } from '../runtime/gemini-app/driver.ts'

export function mergeGeminiAppConfig(cur: GeminiAppConfig, patch: Partial<GeminiAppConfig>): GeminiAppConfig {
  return {
    ...cur,
    ...(typeof patch.enabled === 'boolean' ? { enabled: patch.enabled } : {}),
    ...(typeof patch.active === 'boolean' ? { active: patch.active } : {}),
    ...(patch.poolPolicy === 'manual_order' || patch.poolPolicy === 'least_recently_used'
      ? { poolPolicy: patch.poolPolicy }
      : {}),
    ...(typeof patch.dispatchTimeoutMs === 'number' && patch.dispatchTimeoutMs > 0
      ? { dispatchTimeoutMs: patch.dispatchTimeoutMs }
      : {}),
    ...(typeof patch.slotWaitTimeoutMs === 'number' && patch.slotWaitTimeoutMs > 0
      ? { slotWaitTimeoutMs: patch.slotWaitTimeoutMs }
      : {}),
    ...(typeof patch.defaultCooldownMs === 'number' && patch.defaultCooldownMs > 0
      ? { defaultCooldownMs: patch.defaultCooldownMs }
      : {}),
    ...(typeof patch.maxConcurrentPerAccount === 'number' && patch.maxConcurrentPerAccount >= 1
      ? { maxConcurrentPerAccount: Math.min(15, Math.floor(patch.maxConcurrentPerAccount)) }
      : {}),
    ...(typeof patch.taskIdleTimeoutMs === 'number' && patch.taskIdleTimeoutMs >= 0
      ? { taskIdleTimeoutMs: patch.taskIdleTimeoutMs }
      : {}),
    ...(typeof patch.dynamicProxyPort === 'number' && patch.dynamicProxyPort >= 0 && patch.dynamicProxyPort <= 65535
      ? { dynamicProxyPort: Math.floor(patch.dynamicProxyPort) }
      : {}),
  }
}

export function maskPoolData(data: GeminiAppPoolData): GeminiAppPoolData {
  return {
    ...data,
    accounts: data.accounts.map((a) => (a.proxyUrl ? { ...a, proxyUrl: maskProxyUrl(a.proxyUrl) } : { ...a })),
  }
}

export function compatibleDriverKindsForHost(platform: NodeJS.Platform): readonly GeminiAppDriverKind[] {
  const local = GeminiDriverRegistry.defaultDriverKindForPlatform(platform)
  return local === 'remote-worker' ? ['remote-worker'] : [local, 'remote-worker']
}

export function failedIsolatedCaps(kind: GeminiAppDriverKind, err: unknown): DriverCapabilities {
  return {
    platform: kind === 'local-windows' ? 'win32' : 'darwin',
    driverKind: kind,
    taskMode: false,
    connectedFolders: false,
    backgroundDelivery: true,
    multiAccountMode: kind === 'local-windows' ? 'multi-profile' : 'single',
    maxConcurrentTasks: 4,
    supportsDynamicProxy: kind === 'local-windows',
    appRunning: false,
    signedIn: false,
    diagnosticError: err instanceof Error ? err.message : String(err),
  }
}
