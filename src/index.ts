// dsh-agy-link host assembly (spec section 5): dormant-safe detection,
// LlmAdapter registration, /agy commands, agy_ask tool, auth helper, and
// the /plugins/agy-link/* HTTP surface the client half polls. Everything
// registers as cordis effects, so uninstalling the plugin rolls it back
// cleanly.
//
// Service construction lives in src/host/services.ts, lifecycle wiring in
// src/host/plugin-wiring.ts, and HTTP route bodies in src/transport/http/routes/*;
// this file is the composition root.
import type { Context } from '@deepseek-ai/cordis'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stateDir } from './common/config.ts'
import { runBootHygiene } from './host/boot-hygiene.ts'
import { scheduleBootMaintenance, sweepDiagnosticsAsync, sweepOldCrashesAsync } from './host/boot-maintenance.ts'
import { sweepContextTransfers } from './provider/context-transfer-file.ts'
import { observeBridgeAssemblies } from './host/bridge-steps.ts'
import { teardownBridgeState } from './host/mcp-bridge.ts'
import { closeProxyAgents } from './host/net.ts'
import {
  createAdapterSync,
  mountBackgroundSchedulers,
  mountBootProbes,
  mountHostTools,
  mountMcpBridgeController,
  registerCommandsAndAutoTranslate,
} from './host/plugin-wiring.ts'
import { createQuotaPoller } from './host/quota-poller.ts'
import { handleRoutingConfigChange } from './host/routing-sync.ts'
import { createHostServices } from './host/services.ts'
import { runMacKeychainHygieneAsync } from './runtime/agy/keychain-async.ts'
import { warmSystemProxyAsync } from './runtime/net/system-proxy.ts'
import { registerRoutes, type WebServerLike } from './transport/http/router.ts'

export const name = 'dsh-agy-link'
// webServer and tools are optional: the plugin loads headless too.
export const inject = ['llm', 'commands']

export function apply(ctx: Context, entryConfig: Record<string, unknown> = {}): void {
  void warmSystemProxyAsync()
  const services = createHostServices(ctx, entryConfig)
  const { getConfig, log, pool, quota, auth, poolAuth, acpPool, notifyPicker, bridgeState, webServerPort } = services

  observeBridgeAssemblies(ctx, services.bridgeSteps, () => bridgeState.bridge !== null || (getConfig().mcpBridge && getConfig().enabled))
  runBootHygiene(services)
  if (process.platform === 'darwin') {
    // Schedule ahead of BOOT_PROBE_DELAY_MS (1500ms) while staying off the sync
    // apply() hot path, so post-reboot locked isolated keychains are re-provisioned
    // before any boot probe spawns agy.
    const kcTimer = setTimeout(() => {
      void runMacKeychainHygieneAsync({
        accounts: services.pool.getAccounts(),
        cacheFile: join(stateDir(), 'keychain-hygiene-cache.json'),
        log,
      }).catch(() => undefined)
    }, 50)
    kcTimer.unref?.()
    ctx.effect(() => () => clearTimeout(kcTimer))
  }

  const stopBootMaintenance = scheduleBootMaintenance({
    accounts: () => services.pool.getAccounts(),
    sweepStaging: () => services.pool.sweepStaleStaging(),
    sweepLogs: () => services.pool.sweepOldLogs(getConfig().logRetentionDays),
    sweepStagingAsync: (run) => services.pool.sweepStaleStagingAsync(run),
    sweepLogsAsync: (run) => services.pool.sweepOldLogsAsync(getConfig().logRetentionDays, run),
    sweepContextTransfersAsync: () => sweepContextTransfers(),
    sweepCrashesAsync: async (run, now) => {
      const maxAgeMs = Math.max(1, getConfig().logRetentionDays) * 86_400_000
      let removed = await sweepOldCrashesAsync(homedir(), run, now, maxAgeMs)
      for (const acc of services.pool.getAccounts()) {
        if (run.stopped) break
        if (acc.dir && acc.systemHome !== true) {
          removed += await sweepOldCrashesAsync(acc.dir, run, now, maxAgeMs)
        }
      }
      return removed
    },
    sweepDiagnosticsAsync: (run, now) =>
      sweepDiagnosticsAsync(join(stateDir(), 'diagnostics'), run, now, Math.max(1, getConfig().logRetentionDays) * 86_400_000),
    ...(getConfig().syncAccountCustomizations ? { syncEcosystem: () => services.ecosystem?.syncAllAsync() } : {}),
    log,
    reapOrphans: getConfig().reapOrphanMcp,
  })
  ctx.effect(() => () => stopBootMaintenance())

  mountBootProbes(ctx, services)

  const syncAdapterRegistration = createAdapterSync(ctx, services)
  services.setAdapterSync?.(syncAdapterRegistration)
  syncAdapterRegistration()

  registerCommandsAndAutoTranslate(ctx, services)

  let pluginDisposing = false
  let bridgeDisposed = false
  const tools = mountHostTools(ctx, services, () => pluginDisposing)

  const quotaPoller = createQuotaPoller({
    getConfig,
    refreshAllQuotas: (isBoot) => quota.refreshAllQuotas(
      false,
      isBoot ? { minStaleMs: Math.floor(Math.max(60_000, getConfig().quotaPollIntervalMs) * 0.8) } : undefined,
    ),
  })

  const bridgeScriptPath = fileURLToPath(new URL('./bridge.mjs', import.meta.url))
  const { syncMcpBridge, askBridge } = mountMcpBridgeController(ctx, services, bridgeScriptPath, () => bridgeDisposed)

  services.onConfigWritten = (key, value) => {
    syncAdapterRegistration()
    tools.syncTools()
    syncMcpBridge()
    askBridge.sync()
    quotaPoller.sync()
    handleRoutingConfigChange(services, key, value)
    bridgeState.bridge?.noteToolsChanged()
  }

  services.hostDir = fileURLToPath(new URL('.', import.meta.url))
  ctx.inject(['webServer'], (sub) => {
    const webServer = sub.get('webServer') as WebServerLike | undefined
    if (!webServer) return
    webServerPort.current = (webServer as { port?: number }).port
    return registerRoutes(webServer, services)
  })

  mountBackgroundSchedulers(ctx, services, quotaPoller)

  ctx.effect(() => () => {
    // Flip BEFORE tearing down ACP/tools so any trailing tool event flushed
    // by disposal cannot emit a doomed `agy_tool` call (`UNKNOWN_TOOL`).
    pluginDisposing = true
    bridgeDisposed = true
    services.backgroundWakeup.dispose()
    services.quotaRefresher?.dispose()
    services.translationWorkers?.dispose()
    services.btw.dispose()
    void services.geminiApp.dispose()
    services.pool.dispose()
    services.store.dispose()
    acpPool.dispose()
    auth.dispose()
    void poolAuth.cancel()
    tools.disposeTools()
    void teardownBridgeState(bridgeState)
    void closeProxyAgents()
  })
}
