// Cohesive Cordis lifecycle wiring extracted from src/index.ts (`apply`)
// so the composition root remains concise and every function stays <= 120 lines.
import type { Context } from '@deepseek-ai/cordis'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import { join } from 'node:path'
import { stateDir } from '../common/config.ts'
import { GEMINI_APP_PROVIDER_ID } from '../common/gemini-app-types.ts'
import { AUTH_FAST_REVERIFY_MS } from '../common/pool-types.ts'
import { PROVIDER_ID } from '../common/types.ts'
import { agyNotInstalledMessage } from '../provider/call-context.ts'
import { stopAgyReaper } from '../runtime/agy/reaper.ts'
import { resolveLightweightNodeRuntime } from '../runtime/agy/node-bin.ts'
import { agySlashCommandDefinitions } from './agy-slash-commands.ts'
import { mcpBridgeUserQuestionsOpts, mountAskQuestionBridge, mountBridgedPlanReviewFix } from './ask-bridge-mount.ts'
import { defineAgyAskTool } from './ask-tool.ts'
import { btwCommandDefinition } from './btw-command.ts'
import { agyCommandDefinition, buildAgyCommandDeps } from './commands.ts'
import type { GoalServiceLike } from './commands/shared.ts'
import { sdkDeclaresTool } from './host-tools.ts'
import { defineAgyImageTool } from './image-tool.ts'
import { defineAgyMediaTool, defineAgyResearchTool } from './media-tools.ts'
import {
  agyMcpConfigPath,
  createBridgeReadyGate,
  mcpRegistryTargets,
  pruneBridgeRegistryTargets,
  pruneStaleBridgeToolStateCaches,
  reconcileBridgeScopeRestores,
  registerBridgeMcpConfig,
  retryPendingBridgeRestores,
  sanitizeShimPath,
  startMcpBridge,
  syncStandaloneSchemaDoctor,
  teardownBridgeState,
  type ToolsServiceLike,
} from './mcp-bridge.ts'
import { createLazyMcpCapability } from './mcp-toolbox.ts'
import { sweepDir } from './media.ts'
import { sweepMediaCache } from './media-transcode.ts'
import { defineAgyMirrorTool, MIRROR_TOOL_NAME, WRAPPER_TOOL_NAME } from './mirror-tool.ts'
import { setRuntimeAgyVersion } from './oauth.ts'
import { optionalService } from './optional-service.ts'
import type { QuotaPollerHandle } from './quota-poller.ts'
import { compareVersions, isolatedHomeEnv, MIN_AGY_VERSION } from './runner.ts'
import type { HostServices } from './services.ts'
import { tslCommandDefinition } from './tsl-command.ts'

const BOOT_PROBE_DELAY_MS = 1_500
const BOOT_PROBE_RETRY_MS = 20_000

/** Mount boot binary/version/catalog probes and periodic catalog refresh. */
export function mountBootProbes(
  ctx: Context,
  services: HostServices,
): void {
  const { getConfig, log, bin, catalog, notifyPicker } = services
  let bootProbeTimer: ReturnType<typeof setTimeout> | null = null
  let bootProbeAttempts = 0
  let bootProbeStopped = false

  const runBootProbe = async (): Promise<void> => {
    if (!getConfig().enabled) {
      services.status.dormantReason = 'disabled by config'
      log('dormant: disabled by config')
      return
    }
    const currentBin = bin()
    if (!currentBin) {
      services.status.dormantReason = agyNotInstalledMessage(getConfig())
      log('dormant: agy binary not found')
      return
    }
    const vp = (async () => {
      try {
        services.status.version = await services.resolveVersion()
        setRuntimeAgyVersion(services.status.version)
        catalog.syncAgyVersion(services.status.version)
        if (services.status.version && compareVersions(services.status.version, MIN_AGY_VERSION) < 0) {
          services.status.dormantReason = 'agy ' + services.status.version + ' is older than ' + MIN_AGY_VERSION + ' — run: agy update'
          log('dormant: ' + services.status.dormantReason)
          return
        }
        services.status.dormantReason = null
        log('agy detected: ' + (services.status.version ?? 'unknown version'))
      } catch {
        log('version probe failed — continuing with fallback catalog')
      }
    })()
    await vp
    if (services.status.dormantReason !== null) return

    const poolData = services.pool.getPoolData()
    const activeId = services.pool.getActiveAccountId('google') ?? poolData.lastActiveAccountId ?? poolData.primaryAccountId
    await catalog.refreshIfNeeded(activeId).catch(() => undefined)
    notifyPicker()
    if (getConfig().poolWideCatalog) {
      void catalog.warmAccounts(services.pool.getAccounts()).catch(() => undefined)
    }
  }

  const scheduleBootProbe = (delayMs: number): void => {
    if (bootProbeStopped) return
    bootProbeTimer = setTimeout(() => {
      if (!getConfig().bootProbeEnabled) return
      if (bootProbeAttempts < 30 && services.adapter.activeRunCount() > 0) {
        bootProbeAttempts++
        scheduleBootProbe(BOOT_PROBE_RETRY_MS)
        return
      }
      void runBootProbe()
    }, delayMs)
    bootProbeTimer.unref?.()
  }

  scheduleBootProbe(BOOT_PROBE_DELAY_MS)
  ctx.effect(() => () => {
    bootProbeStopped = true
    if (bootProbeTimer !== null) clearTimeout(bootProbeTimer)
  })

  const catalogPollTimer = setInterval(() => {
    const activeId = services.pool.getActiveAccountId('google')
    void catalog.refreshIfNeeded(activeId).catch(() => undefined)
  }, 30 * 60_000)
  catalogPollTimer.unref?.()
  ctx.effect(() => () => { clearInterval(catalogPollTimer); stopAgyReaper() })
}

/** Register `/agy`, `/a*`, `/btw`, `/tsl` slash commands and post-turn auto-translation. */
export function registerCommandsAndAutoTranslate(ctx: Context, services: HostServices): void {
  const { getConfig, btw, webServerPort, translation, setOverride, sessionAuto, sessionsSvc } = services
  const agyDeps = buildAgyCommandDeps({
    services,
    goals: () => optionalService<GoalServiceLike>(ctx, 'goals'),
    agents: () => optionalService<{ get(id: unknown): unknown }>(ctx, 'agents'),
  })
  ctx.commands.register(agyCommandDefinition(agyDeps))
  if (getConfig().slashCommandsEnabled !== false) {
    for (const def of agySlashCommandDefinitions({
      deps: () => agyDeps,
      armForcedPlan: services.armForcedPlan,
      clearForcedPlan: services.clearForcedPlan,
      planMode: () => ctx.get('planMode' as never) as { enter?: (agent: unknown) => unknown } | undefined,
    })) {
      ctx.commands.register(def)
    }
  }
  if (getConfig().btwEnabled !== false) {
    ctx.commands.register(
      btwCommandDefinition({ btw: () => btw, isWebActive: () => webServerPort.current !== undefined }),
    )
  }
  if (getConfig().tslEnabled !== false) {
    ctx.commands.register(
      tslCommandDefinition({
        cfg: getConfig,
        translate: () => translation,
        setOverride,
        sessionAuto: {
          get: (id) => sessionAuto.get(id),
          set: (id, value) => {
            if (value === undefined) sessionAuto.delete(id)
            else sessionAuto.set(id, value)
          },
        },
        sessions: () => sessionsSvc(),
      }),
    )
  }
  ctx.effect(() => {
    const unlisten = ctx.on(
      'session/event',
      (subject: unknown, event: unknown) => {
        try {
          const ev = event as { type?: string; data?: { turn?: unknown; reason?: { kind?: string } } } | null
          if (ev === null || ev.type !== 'turn/end') return
          if (ev.data?.reason?.kind !== 'completed') return
          const turn = ev.data?.turn
          if (typeof turn !== 'number') return
          const session = subject as { id?: unknown } | null
          const id = session?.id === undefined || session?.id === null ? '' : String(session.id)
          if (id === '') return
          void translation.autoTranslateTurn(id, turn).catch(() => undefined)
        } catch {
          return
        }
      },
      { global: true },
    )
    return () => { if (typeof unlisten === 'function') unlisten() }
  })
}

export function resolveAgentsSvcFromCtx(ctx: Context): { get(id: unknown): unknown } | undefined {
  const svc = ctx.get('agents') as { get(id: unknown): unknown } | undefined
  return svc ?? (ctx as unknown as { agents?: { get(id: unknown): unknown } }).agents
}

function toggleToolRegistration(
  ref: { current: null | (() => void) },
  svc: { register: (t: unknown) => unknown } | null,
  want: boolean,
  factory: () => unknown,
): boolean {
  if (want && ref.current === null && svc) {
    const reg = svc.register(factory()) as unknown as () => void
    ref.current = typeof reg === 'function' ? reg : null
    return ref.current !== null
  }
  if (!want && ref.current !== null) {
    ref.current()
    ref.current = null
    return true
  }
  return false
}

interface SessionDerivedMessage {
  role?: string
  source?: {
    reset?: boolean
    sections?: ReadonlyArray<{ name?: string; contentIndex?: number }>
  }
  content?: ReadonlyArray<{ type?: string; text?: string }>
}

function hasPtcMirror(agent: unknown): boolean {
  const messages = (agent as { session?: { deriveMessages?: () => SessionDerivedMessage[] } } | undefined)
    ?.session?.deriveMessages?.() ?? []
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (!msg || msg.role !== 'system') continue
    const source = msg.source
    const sdkSection = source?.sections?.find((s) => s.name === 'tools:sdk')
    if (sdkSection) {
      const part = sdkSection.contentIndex === undefined ? undefined : msg.content?.[sdkSection.contentIndex]
      return part?.type === 'text' && sdkDeclaresTool(part.text, MIRROR_TOOL_NAME)
    }
    if (source?.reset) break
  }
  return false
}

/** Register reactive `tools` sub-fiber (`agy_ask`, `agy_image`, `agy_media`, `agy_research`, `agy_tool` mirror). */
export function mountHostTools(ctx: Context, services: HostServices, isDisposing: () => boolean) {
  const { getConfig, bin, version, pool, catalog, imageService, mediaService, runs, log, readEffortUnsupported, rememberEffortUnsupported } = services
  const toolsSvcRef: { current: { register: (t: unknown) => unknown; get?: (name: string, scope?: unknown) => unknown } | null } = { current: null }
  const askToolDispose = { current: null as null | (() => void) }
  const imageToolDispose = { current: null as null | (() => void) }
  const mediaToolDispose = { current: null as null | (() => void) }
  const researchToolDispose = { current: null as null | (() => void) }
  const mirrorToolDispose = { current: null as null | (() => void) }
  const preExecuteDispose = { current: null as null | (() => void) }

  services.setMirrorToolCheck((sessionId?: string): boolean => {
    if (isDisposing() || mirrorToolDispose.current === null || toolsSvcRef.current === null) return false
    if (typeof toolsSvcRef.current.get === 'function') {
      let agent: unknown
      try {
        agent = sessionId ? resolveAgentsSvcFromCtx(ctx)?.get(sessionId) : undefined
        if (toolsSvcRef.current.get(MIRROR_TOOL_NAME, agent) !== undefined) return true
      } catch {
        return true
      }
      try {
        return toolsSvcRef.current.get(WRAPPER_TOOL_NAME, agent) !== undefined && hasPtcMirror(agent)
      } catch {
        return false
      }
    }
    return true
  })

  const syncAllTools = (): boolean => {
    const cfg = getConfig()
    const hasBin = bin() !== null
    const hasImage = cfg.enabled && cfg.imageTool && (hasBin || mediaService.hasAuthorizedBackendFor('image'))
    const hasMedia = cfg.enabled && cfg.mediaTool && (
      mediaService.hasAuthorizedBackendFor('video')
      || mediaService.hasAuthorizedBackendFor('music')
      || mediaService.hasAuthorizedBackendFor('tts')
    )
    const hasResearch = cfg.enabled && cfg.researchTool && mediaService.hasAuthorizedBackendFor('deep_research')
    let changed = false
    changed = toggleToolRegistration(askToolDispose, toolsSvcRef.current, cfg.askTool && hasBin, () =>
      defineAgyAskTool({
        cfg: getConfig, bin, pool: () => pool, geminiKeys: () => services.geminiKeys,
        agyVersion: version, resolveAgyVersion: services.resolveVersion,
        acquire: (sig) => services.semaphore.acquire(sig), log, catalog: () => catalog.get(),
        effortUnsupported: () => readEffortUnsupported(), onEffortUnsupported: (m) => rememberEffortUnsupported(m),
      }),
    ) || changed
    changed = toggleToolRegistration(imageToolDispose, toolsSvcRef.current, hasImage, () =>
      defineAgyImageTool({ imageService: () => imageService, log }),
    ) || changed
    changed = toggleToolRegistration(mediaToolDispose, toolsSvcRef.current, hasMedia, () =>
      defineAgyMediaTool({ mediaService: () => mediaService, log }),
    ) || changed
    changed = toggleToolRegistration(researchToolDispose, toolsSvcRef.current, hasResearch, () =>
      defineAgyResearchTool({ mediaService: () => mediaService, log }),
    ) || changed
    const mirrorChanged = toggleToolRegistration(mirrorToolDispose, toolsSvcRef.current, cfg.enabled && hasBin, () =>
      defineAgyMirrorTool({ runs }),
    )
    if (mirrorChanged && mirrorToolDispose.current !== null) log('agy_tool mirror registered with the tools service')
    return changed || mirrorChanged
  }

  ctx.inject(['tools'], (sub) => {
    toolsSvcRef.current = sub.get('tools') as { register: (t: unknown) => unknown }
    syncAllTools()
    const unsubRouting = services.routingBus.subscribe(() => {
      if (syncAllTools()) services.bridgeState.bridge?.noteToolsChanged()
    })
    const unlisten = sub.on(
      'tools/pre-execute',
      async (exec: ToolExecution, next: () => Promise<PreToolDecision>): Promise<PreToolDecision> =>
        exec.name === 'agy_tool' ? { kind: 'allow' } : next(),
      { prepend: true, global: true },
    )
    preExecuteDispose.current = typeof unlisten === 'function' ? unlisten : null
    return () => {
      unsubRouting()
      preExecuteDispose.current?.(); preExecuteDispose.current = null
      askToolDispose.current?.(); askToolDispose.current = null
      imageToolDispose.current?.(); imageToolDispose.current = null
      mediaToolDispose.current?.(); mediaToolDispose.current = null
      researchToolDispose.current?.(); researchToolDispose.current = null
      mirrorToolDispose.current?.(); mirrorToolDispose.current = null
      toolsSvcRef.current = null
    }
  })

  return {
    syncTools: () => { syncAllTools() },
    disposeTools: () => {
      askToolDispose.current?.(); imageToolDispose.current?.()
      mediaToolDispose.current?.(); researchToolDispose.current?.(); mirrorToolDispose.current?.()
    },
  }
}

/** Mount media cleanup, quota polling, auth fast-reverify, and scheduled weekly warmup timers. */
export function mountBackgroundSchedulers(ctx: Context, services: HostServices, quotaPoller: QuotaPollerHandle): void {
  const { getConfig, mediaDir, quota, warmup } = services
  ctx.effect(() => {
    const timer = setInterval(() => {
      void sweepDir(mediaDir(), getConfig().mediaTtlMs).catch(() => undefined)
      void sweepMediaCache(join(stateDir(), 'media-cache')).catch(() => undefined)
    }, Math.max(60_000, Math.min(getConfig().mediaTtlMs, 3_600_000)))
    timer.unref?.()
    return () => clearInterval(timer)
  })
  ctx.effect(() => { quotaPoller.sync(); return () => quotaPoller.stop() })
  ctx.effect(() => {
    let running = false
    const timer = setInterval(() => {
      if (running || !getConfig().enabled) return
      running = true
      void quota.reverifyFlaggedAccounts().catch(() => undefined).finally(() => { running = false })
    }, AUTH_FAST_REVERIFY_MS)
    timer.unref?.()
    return () => clearInterval(timer)
  })
  ctx.effect(() => {
    let running = false
    const checkWarmup = (): void => {
      if (running) return
      const cfg = getConfig()
      if (!cfg.enabled || !cfg.autoWarmup) return
      running = true
      void warmup.runScheduledWarmup().catch(() => undefined).finally(() => { running = false })
    }
    const timer = setInterval(checkWarmup, 300_000)
    timer.unref?.()
    return () => clearInterval(timer)
  })
}

/** Mount the MCP bridge & ask_user_question bridge controller. */
export function mountMcpBridgeController(
  ctx: Context,
  services: HostServices,
  bridgeScriptPath: string,
  isDisposed: () => boolean,
) {
  const { getConfig, log, pool, adapter, bridgeState } = services
  let bridgeStarting = false
  const accountDirs = () => pool.getAccounts().flatMap((acc) => (acc.dir ? [acc.dir] : []))
  const resolveSessionAgent = (id: string) => resolveAgentsSvcFromCtx(ctx)?.get(id)
  const askBridge = mountAskQuestionBridge(ctx, {
    bridgeScript: bridgeScriptPath, askState: services.askBridgeState, getConfig, accountDirs,
    resolveAgent: resolveSessionAgent, activeRun: (id) => adapter.activeRun(id), log,
  })
  mountBridgedPlanReviewFix(ctx)
  const registryTargets = (cfg: ReturnType<typeof getConfig>): string[] =>
    mcpRegistryTargets(cfg, accountDirs(), isolatedHomeEnv, process.cwd())

  const applyStandaloneDoctor = () => {
    const cur = getConfig()
    const curWant = cur.mcpBridge && cur.enabled
    const rt = resolveLightweightNodeRuntime()
    syncStandaloneSchemaDoctor(bridgeState, !curWant && cur.enabled ? registryTargets(cur) : [], {
      enabled: cur.enabled && cur.mcpSchemaDoctor && !curWant,
      shimScript: sanitizeShimPath(bridgeScriptPath),
      nodeBin: rt.nodeBin,
      isElectron: rt.isElectron,
      log,
    })
  }

  const startBridgeAsync = (): void => {
    bridgeStarting = true
    const gate = createBridgeReadyGate()
    bridgeState.ready = gate
    void (async () => {
      try {
        const toolsSvc = ctx.get('tools') as ToolsServiceLike | undefined
        const bridge = await startMcpBridge({
          bridgeScript: bridgeScriptPath,
          tools: () => (ctx.get('tools') as ToolsServiceLike | undefined),
          readImage: ref => services.readSessionImage(ref),
          allowlist: () => getConfig().mcpToolAllowlist,
          nativeWeb: () => getConfig().mcpNativeWeb,
          scope: () => getConfig().mcpBridgeScope,
          alwaysLoadMaxBytes: () => getConfig().mcpAlwaysLoadMaxBytes,
          eagerTools: () => getConfig().mcpEagerTools,
          lazyMcpTools: createLazyMcpCapability({ version: () => services.status.version, resolveVersion: services.resolveVersion }),
          resolveStep: (token) => services.bridgeSteps.resolve(token),
          ...mcpBridgeUserQuestionsOpts(ctx, { getConfig, resolveAgent: resolveSessionAgent, activeRun: (id) => adapter.activeRun(id) }),
          log,
        })
        const current = getConfig()
        if (isDisposed() || !current.enabled || !current.mcpBridge) {
          await bridge.close()
          return
        }
        bridgeState.bridge = bridge
        const uniqueTargets = registryTargets(current)
        const cacheTargets = [...uniqueTargets, agyMcpConfigPath(), ...accountDirs().map(dir => agyMcpConfigPath('', isolatedHomeEnv(dir)))]
        void pruneStaleBridgeToolStateCaches(cacheTargets, bridge.port, log).catch(() => {})
        for (const file of uniqueTargets) registerBridgeMcpConfig(bridgeState, file, current.mcpSchemaDoctor)
        log('mcp bridge ready at ' + bridge.url + ' (registries: ' + uniqueTargets.join(', ') + ')' + (toolsSvc ? '' : ' (tools service not yet available)'))
      } catch (e) {
        await teardownBridgeState(bridgeState)
        log('mcp bridge failed to start: ' + String(e))
      } finally {
        bridgeStarting = false
        gate.settle()
        if (bridgeState.ready === gate) bridgeState.ready = null
      }
    })()
  }

  const syncMcpBridge = (): void => {
    const cfg = getConfig()
    const targets = cfg.enabled ? registryTargets(cfg) : []
    pruneBridgeRegistryTargets(targets, log)
    const want = cfg.mcpBridge && cfg.enabled
    // A pending restore from an earlier teardown is retried on every sync,
    // including while the bridge stays disabled/absent or has no registry
    // targets (registerBridgeMcpConfig, its other retry caller, is skipped
    // then and prune cannot drop our own live-pid entry).
    if (bridgeState.bridge === null) {
      retryPendingBridgeRestores(bridgeState)
    } else if (want) {
      reconcileBridgeScopeRestores(bridgeState, targets)
    }
    if (!want && bridgeState.bridge !== null) {
      void teardownBridgeState(bridgeState).then(() => { if (!isDisposed()) applyStandaloneDoctor() })
    } else {
      applyStandaloneDoctor()
    }
    if (want && bridgeState.bridge === null && !bridgeStarting) {
      startBridgeAsync()
    } else if (want && bridgeState.bridge !== null) {
      for (const file of targets) registerBridgeMcpConfig(bridgeState, file, cfg.mcpSchemaDoctor)
    }
  }
  syncMcpBridge()
  return { syncMcpBridge, askBridge }
}

type AdapterHandle = { replace?: (providers: string[]) => void; dispose?: () => void } | null

function syncSingleAdapter(
  ctx: Context,
  log: (msg: string, level?: 'info' | 'warn') => void,
  providerId: string,
  adapter: unknown,
  enabled: boolean,
  current: AdapterHandle,
): AdapterHandle {
  if (enabled) {
    if (current === null) {
      try {
        const next = (ctx.llm.registerAdapter([providerId], adapter as never) as unknown as AdapterHandle) ?? {}
        log('registered provider route: ' + providerId)
        return next
      } catch (e) {
        log(`adapter registration failed (${providerId}): ${String(e)}`)
        return null
      }
    }
    if (typeof current.replace === 'function') current.replace([providerId])
    return current
  }
  if (current !== null) {
    if (typeof current.replace === 'function') {
      current.replace([])
      return current
    }
    if (typeof current.dispose === 'function') {
      current.dispose()
      return null
    }
  }
  return current
}

export function createAdapterSync(ctx: Context, services: HostServices): () => void {
  const { getConfig, log, adapter, geminiApp } = services
  let agyHandle: AdapterHandle = null
  let geminiAppHandle: AdapterHandle = null
  let lastAgyEnabled: boolean | null = null
  let lastAgyProviderName: string | null = null
  let lastStandaloneGeminiAppEnabled: boolean | null = null
  return () => {
    const agyEnabled = getConfig().enabled
    const nextAgyName = agyEnabled ? adapter.providerInfo(PROVIDER_ID).name : null
    if (agyEnabled !== lastAgyEnabled || nextAgyName !== lastAgyProviderName) {
      agyHandle = syncSingleAdapter(ctx, log, PROVIDER_ID, adapter, agyEnabled, agyHandle)
      lastAgyEnabled = agyEnabled
      lastAgyProviderName = nextAgyName
    }
    // When the unified Antigravity route is enabled, AgyAdapter already owns
    // active-account model scoping and Gemini App routing — never register a
    // second simultaneous `gemini-app` provider that would leak Gemini App
    // models while an Antigravity OAuth account is active (or duplicate them
    // when Gemini App is active). Only register standalone `gemini-app` if
    // the Antigravity route itself is disabled.
    const standaloneGeminiAppEnabled = !agyEnabled && geminiApp.getConfig().enabled
    if (standaloneGeminiAppEnabled !== lastStandaloneGeminiAppEnabled) {
      geminiAppHandle = syncSingleAdapter(
        ctx,
        log,
        GEMINI_APP_PROVIDER_ID,
        geminiApp.adapter,
        standaloneGeminiAppEnabled,
        geminiAppHandle,
      )
      lastStandaloneGeminiAppEnabled = standaloneGeminiAppEnabled
    }
  }
}
