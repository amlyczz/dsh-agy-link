// Pure helpers for GeminiAppHostService to keep the host service composition
// lean and comfortably within the module line budget.

import type {
  DriverCapabilities,
  GeminiAppDriverKind,
  GeminiAppPoolData,
} from '../common/gemini-app-types.ts'
import { maskProxyUrl } from '../common/proxy-validate.ts'
import { GeminiDriverRegistry } from '../runtime/gemini-app/driver.ts'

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
