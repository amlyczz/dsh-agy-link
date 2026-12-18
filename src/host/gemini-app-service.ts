// Self-contained host composition for the Gemini App (Task Mode) peer channel.
// Keeps src/host/services.ts lean and completely decoupled from agy internals.

import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { stateDir } from '../common/config.ts'
import {
  type DriverCapabilities,
  type GeminiAppAccount,
  type GeminiAppConfig,
  type GeminiAppDriverKind,
  type GeminiAppPoolData,
  type GeminiAppPoolPolicy,
} from '../common/gemini-app-types.ts'
import { isGeminiAppModel } from '../common/gemini-app-models.ts'
import { maskProxyUrl } from '../common/proxy-validate.ts'
import { GeminiAppPool, type AddGeminiAppAccountInput } from '../domain/gemini-app/pool.ts'
import { GeminiAppSlotCoordinator, type SlotSnapshot } from '../domain/gemini-app/slot.ts'
import { GeminiTaskAdapter } from '../provider/gemini-app/adapter.ts'
import { GeminiDriverRegistry } from '../runtime/gemini-app/driver.ts'
import { MacOsGeminiDriver } from '../runtime/gemini-app/driver-macos.ts'
import { RemoteGeminiWorkerDriver } from '../runtime/gemini-app/driver-remote.ts'
import { WindowsGeminiDriver } from '../runtime/gemini-app/driver-windows.ts'
import { GeminiAppPoolStore } from '../runtime/gemini-app/pool-store.ts'
import { DynamicProxyGateway, type ProxyGatewayStatus } from '../runtime/net/dynamic-proxy-gateway.ts'

export interface GeminiAppHostServiceDeps {
  readonly baseDir?: string
  readonly resolveWorkdir: (sessionId?: string) => string
  readonly resolveGlobalProxy?: () => string | undefined
  readonly onChanged?: () => void
  readonly log?: (msg: string, level?: 'info' | 'warn') => void
}

export interface GeminiAppPublicStatus {
  readonly enabled: boolean
  readonly active: boolean
  readonly defaultDriverKind: GeminiAppDriverKind
  readonly systemProxy?: string
  readonly detectedEmail?: string
  readonly config: GeminiAppConfig
  readonly capabilities: DriverCapabilities | null
  readonly pool: GeminiAppPoolData
  readonly slot: SlotSnapshot
  readonly proxyGateway: ProxyGatewayStatus
}

function maskPoolData(data: GeminiAppPoolData): GeminiAppPoolData {
  return {
    ...data,
    accounts: data.accounts.map((a) => (a.proxyUrl ? { ...a, proxyUrl: maskProxyUrl(a.proxyUrl) } : { ...a })),
  }
}

function compatibleDriverKindsForHost(platform: NodeJS.Platform): readonly GeminiAppDriverKind[] {
  const local = GeminiDriverRegistry.defaultDriverKindForPlatform(platform)
  return local === 'remote-worker' ? ['remote-worker'] : [local, 'remote-worker']
}

export class GeminiAppHostService {
  readonly pool: GeminiAppPool
  readonly drivers: GeminiDriverRegistry
  readonly slot: GeminiAppSlotCoordinator
  readonly proxyGateway: DynamicProxyGateway
  readonly adapter: GeminiTaskAdapter

  private readonly store: GeminiAppPoolStore
  private readonly resolveGlobalProxy: (() => string | undefined) | undefined
  private readonly onChanged: (() => void) | undefined
  private readonly log: ((msg: string, level?: 'info' | 'warn') => void) | undefined
  private config: GeminiAppConfig
  private cachedCapabilities: DriverCapabilities | null = null
  private cachedDetectedEmail: string | undefined

  constructor(deps: GeminiAppHostServiceDeps) {
    const dir = deps.baseDir ?? join(stateDir(), 'gemini-app-accounts')
    this.store = new GeminiAppPoolStore(dir)
    this.resolveGlobalProxy = deps.resolveGlobalProxy
    this.onChanged = deps.onChanged
    this.log = deps.log

    this.config = this.store.loadConfig()
    const loaded = this.store.load()
    if (!existsSync(this.store.configPath) && loaded.data.accounts.length > 0) {
      this.config = { ...this.config, enabled: true }
      this.persistConfig()
    }
    this.pool = new GeminiAppPool(loaded.data, this.config.defaultCooldownMs)
    if (this.config.enabled === false && this.config.active) this.config = { ...this.config, active: false }
    this.pool.setPolicy(this.config.poolPolicy)
    this.proxyGateway = new DynamicProxyGateway({
      host: '127.0.0.1',
      port: this.config.dynamicProxyPort ?? 0,
    })

    this.drivers = new GeminiDriverRegistry()
    this.drivers.register('local-macos', () => new MacOsGeminiDriver())
    this.drivers.register('local-windows', () => new WindowsGeminiDriver())
    this.drivers.register('remote-worker', () => new RemoteGeminiWorkerDriver())

    this.slot = new GeminiAppSlotCoordinator({
      maxConcurrent: this.config.maxConcurrentPerAccount,
      onSwitchProxy: async (proxyUrl) => {
        const effectiveProxy = proxyUrl || this.effectiveGlobalProxy()
        if (!effectiveProxy && !this.proxyGateway.status().running) return
        if (effectiveProxy && !this.proxyGateway.status().running) {
          await this.proxyGateway.start()
        }
        this.proxyGateway.setUpstream(effectiveProxy)
      },
      onSwitchAccount: async (accountId, signal) => {
        const acc = this.pool.getAccount(accountId)
        if (!acc) return
        const driver = this.drivers.resolve(acc.driverKind)
        await driver.switchAccount(acc, signal)
      },
    })

    this.adapter = new GeminiTaskAdapter({
      pool: this.pool,
      slot: this.slot,
      drivers: this.drivers,
      getConfig: () => this.config,
      resolveWorkdir: deps.resolveWorkdir,
      getProxyEndpoint: () => this.proxyGateway.url() ?? undefined,
      supportedDriverKinds: () => compatibleDriverKindsForHost(process.platform),
      onPoolMutated: () => this.persist(),
    })
  }

  getConfig(): GeminiAppConfig {
    return this.config
  }

  updateConfig(patch: Partial<GeminiAppConfig>): GeminiAppConfig {
    const prevPort = this.config.dynamicProxyPort
    this.config = {
      ...this.config,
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
    this.pool.setPolicy(this.config.poolPolicy)
    this.pool.setDefaultCooldownMs(this.config.defaultCooldownMs)
    this.slot.setMaxConcurrent(this.config.maxConcurrentPerAccount)
    if (this.config.dynamicProxyPort !== undefined && this.config.dynamicProxyPort !== prevPort) {
      this.proxyGateway.setRequestedPort(this.config.dynamicProxyPort)
      if (this.proxyGateway.status().running) {
        void this.proxyGateway.stop().then(() => this.proxyGateway.start()).catch(() => undefined)
      }
    }
    this.persistConfig()
    this.persist()
    this.onChanged?.()
    return this.config
  }

  async probeCapabilities(signal?: AbortSignal): Promise<DriverCapabilities> {
    const kind = GeminiDriverRegistry.defaultDriverKindForPlatform(process.platform)
    const driver = this.drivers.resolve(kind)
    const caps = await driver.probeCapabilities(signal)
    this.cachedCapabilities = caps
    await this.detectCurrentEmail(kind, signal).catch(() => undefined)
    return caps
  }

  /** Best-effort detection of the currently signed-in Gemini desktop email. */
  async detectCurrentEmail(
    driverKind = GeminiDriverRegistry.defaultDriverKindForPlatform(process.platform),
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const driver = this.drivers.resolve(driverKind)
    const timeoutController = new AbortController()
    const timer = setTimeout(() => timeoutController.abort(), 2_500)
    timer.unref?.()
    const onAbort = (): void => timeoutController.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const info = await driver.getCurrentAccount(timeoutController.signal).catch(() => null)
      const email = info?.email?.trim()
      if (email) {
        this.cachedDetectedEmail = email
        return email
      }
      return undefined
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  private effectiveGlobalProxy(): string | undefined {
    const raw = this.resolveGlobalProxy?.()?.trim()
    return raw || undefined
  }

  publicStatus(): GeminiAppPublicStatus {
    const sysProxy = this.effectiveGlobalProxy()
    return {
      enabled: this.config.enabled,
      active: this.config.active,
      defaultDriverKind: GeminiDriverRegistry.defaultDriverKindForPlatform(process.platform),
      ...(sysProxy ? { systemProxy: maskProxyUrl(sysProxy) } : {}),
      ...(this.cachedDetectedEmail ? { detectedEmail: this.cachedDetectedEmail } : {}),
      config: this.config,
      capabilities: this.cachedCapabilities,
      pool: maskPoolData(this.pool.snapshot()),
      slot: this.slot.snapshot(),
      proxyGateway: this.proxyGateway.status(),
    }
  }

  /**
   * Whether this turn should be served by the Gemini App desktop channel.
   * Requires the channel to be enabled AND to own the Gemini route (`active`,
   * set by "设为当前") plus a runnable local account and one of the App's real
   * models (see common/gemini-app-models.ts).
   */
  canServeAgyModel(options: { model: string; purpose?: string }): boolean {
    if (!this.config.enabled || !this.config.active) return false
    if (options.purpose !== undefined && options.purpose !== 'chat') return false
    if (!isGeminiAppModel(options.model)) return false
    const driverKinds = compatibleDriverKindsForHost(process.platform)
    const now = Date.now()
    return this.pool.getAccounts().some((acc) => this.pool.isAccountEligible(acc, { driverKinds, now }))
  }

  addAccount(input: Omit<AddGeminiAppAccountInput, 'id'> & { id?: string }): GeminiAppAccount {
    const id = input.id?.trim() || `gapp_${randomUUID().slice(0, 8)}`
    const acc = this.pool.addAccount({ ...input, id })
    this.persist()
    this.onChanged?.()
    return acc
  }

  removeAccount(id: string): boolean {
    const ok = this.pool.removeAccount(id)
    if (ok) {
      this.persist()
      this.onChanged?.()
    }
    return ok
  }

  setAccountEnabled(id: string, enabled: boolean): boolean {
    const ok = this.pool.setAccountEnabled(id, enabled)
    if (ok) {
      this.persist()
      this.onChanged?.()
    }
    return ok
  }

  setAccountProxy(id: string, proxyUrl?: string): boolean {
    const ok = this.pool.setAccountProxy(id, proxyUrl)
    if (ok) {
      this.persist()
      this.onChanged?.()
    }
    return ok
  }

  setActiveAccount(id: string): boolean {
    const ok = this.pool.setActiveAccount(id)
    if (ok) {
      this.config = { ...this.config, active: true }
      this.persistConfig()
      this.persist()
      this.onChanged?.()
    }
    return ok
  }

  /** The Gemini family route moved back to the Antigravity OAuth pool. */
  clearActive(): void {
    if (!this.config.active) return
    this.config = { ...this.config, active: false }
    this.persistConfig()
    this.onChanged?.()
  }

  clearCooldown(id?: string): void {
    this.pool.clearCooldown(id)
    if (id) this.pool.clearAuthRequired(id)
    this.persist()
    this.onChanged?.()
  }

  reorderAccounts(ids: readonly string[]): boolean {
    const ok = this.pool.reorderAccounts(ids)
    if (ok) {
      this.persist()
      this.onChanged?.()
    }
    return ok
  }

  setPolicy(policy: GeminiAppPoolPolicy): void {
    this.updateConfig({ poolPolicy: policy })
  }

  async dispose(): Promise<void> {
    await this.proxyGateway.stop()
  }

  private persistConfig(): void {
    try {
      this.store.saveConfig(this.config)
    } catch (err) {
      this.log?.(`[gemini-app] failed to persist config: ${String(err)}`, 'warn')
    }
  }

  private persist(): void {
    try {
      this.store.save(this.pool.snapshot())
    } catch (err) {
      this.log?.(`[gemini-app] failed to persist pool: ${String(err)}`, 'warn')
    }
  }
}
