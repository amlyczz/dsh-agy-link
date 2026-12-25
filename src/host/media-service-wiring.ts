// Host composition helper wiring MediaCapabilityService to GeminiAppHostService,
// GeminiKeyPoolManager, proxy-isolated `agyFetch`, and `<stateDir>/media-jobs.json`.

import { join } from 'node:path'
import { stateDir } from '../common/config.ts'
import type { PluginConfig } from '../common/types.ts'
import {
  GeminiApiMediaBackend,
  GeminiAppMediaBackend,
  MediaCapabilityService,
  MediaJobStore,
  resolveDefaultMediaOutputDir,
} from '../features/media/index.ts'
import { GeminiApiMediaClient } from '../runtime/gemini-api/media-client.ts'
import type { GeminiAppHostService } from './gemini-app-service.ts'
import type { GeminiKeyPoolManager } from './gemini-key-pool.ts'
import { agyFetch } from './net.ts'
import { detectSystemProxyNonBlocking } from './wincred.ts'

export function createMediaServiceForHost(opts: {
  readonly getConfig: () => PluginConfig
  readonly geminiApp: GeminiAppHostService
  readonly geminiKeys: GeminiKeyPoolManager
  readonly mediaDir: () => string
  readonly log?: (msg: string, level?: 'info' | 'warn') => void
}): MediaCapabilityService {
  const jobStore = new MediaJobStore(stateDir())
  const resolveOutputDir = () => resolveDefaultMediaOutputDir(opts.getConfig(), opts.mediaDir())
  const resolveDownloadRoot = () => join(opts.mediaDir(), 'incoming')
  const resolveGlobalProxy = () => opts.getConfig().proxyUrl.trim() || detectSystemProxyNonBlocking() || undefined

  const apiClient = new GeminiApiMediaClient(agyFetch)
  const apiBackend = new GeminiApiMediaBackend({
    client: apiClient,
    keyPool: opts.geminiKeys,
    jobStore,
    getConfig: opts.getConfig,
    resolveOutputDir,
    resolveGlobalProxy,
  })

  const appBackend = new GeminiAppMediaBackend({
    pool: {
      isEnabled: () => opts.geminiApp.getConfig().enabled,
      supportedDriverKinds: () => opts.geminiApp.supportedDriverKinds(),
      getAccount: (id) => opts.geminiApp.pool.getAccount(id),
      isAccountKnownSignedOut: (id) => opts.geminiApp.isAccountKnownSignedOut(id),
      selectAccountForCapability: (cap, avoidIds) => opts.geminiApp.pool.selectAccountForCapability(cap, {
        avoidIds,
        driverKinds: opts.geminiApp.supportedDriverKinds(),
      }),
      effectiveProxyFor: (acc) => opts.geminiApp.effectiveProxyFor(acc),
      recordCapabilityCooldown: (id, cap, ms, reason, unsupported) => {
        opts.geminiApp.recordCapabilityCooldown(id, cap, ms, reason, unsupported)
      },
      clearCapabilityCooldown: (id, cap) => {
        opts.geminiApp.clearCapabilityCooldown(id, cap)
      },
      recordSuccess: (id) => {
        opts.geminiApp.pool.recordSuccess(id)
      },
    },
    drivers: opts.geminiApp.drivers,
    jobStore,
    getConfig: opts.getConfig,
    resolveOutputDir,
    resolveDownloadRoot,
    resolveWorkdir: () => opts.getConfig().workspaceRoot || process.cwd(),
  })

  return new MediaCapabilityService({
    getConfig: opts.getConfig,
    jobStore,
    apiBackend,
    appBackend,
    ...(opts.log ? { log: opts.log } : {}),
  })
}
