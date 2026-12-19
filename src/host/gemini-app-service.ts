// Self-contained host composition for the Gemini App (Task Mode) peer channel.
// Keeps src/host/services.ts lean and completely decoupled from agy internals.

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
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
import { GeminiAppSessionThreadStore } from '../runtime/gemini-app/session-threads-store.ts'
import { DynamicProxyGateway, type ProxyGatewayStatus } from '../runtime/net/dynamic-proxy-gateway.ts'
import { compatibleDriverKindsForHost, failedIsolatedCaps, maskPoolData } from './gemini-app-caps.ts'

export interface GeminiAppHostServiceDeps {
  readonly baseDir?: string
  readonly resolveWorkdir: (sessionId?: string) => string
  readonly resolveGlobalProxy?: () => string | undefined
  readonly onChanged?: () => void
  readonly log?: (msg: string, level?: 'info' | 'warn') => void
  readonly platform?: NodeJS.Platform
}

export interface GeminiAppPublicStatus {
  readonly enabled: boolean
  readonly active: boolean
  readonly defaultDriverKind: GeminiAppDriverKind
  readonly systemProxy?: string
  readonly detectedEmail?: string
  readonly config: GeminiAppConfig
  readonly capabilities: DriverCapabilities | null
  readonly accountCapabilities?: Readonly<Record<string, DriverCapabilities>>
  readonly pool: GeminiAppPoolData
  readonly slot: SlotSnapshot
  readonly proxyGateway: ProxyGatewayStatus
}

export class GeminiAppHostService {
  readonly pool: GeminiAppPool
  readonly drivers: GeminiDriverRegistry
  readonly slot: GeminiAppSlotCoordinator
  readonly proxyGateway: DynamicProxyGateway
  readonly adapter: GeminiTaskAdapter

  private readonly baseDir: string
  private readonly store: GeminiAppPoolStore
  private readonly threadStore: GeminiAppSessionThreadStore
  private readonly resolveGlobalProxy: (() => string | undefined) | undefined
  private readonly onChanged: (() => void) | undefined
  private readonly log: ((msg: string, level?: 'info' | 'warn') => void) | undefined
  private readonly platform: NodeJS.Platform
  private config: GeminiAppConfig
  private cachedCapabilities: DriverCapabilities | null = null
  private readonly cachedAccountCapabilities = new Map<string, DriverCapabilities>()
  private cachedDetectedEmail: string | undefined
  private inflightProbe: Promise<DriverCapabilities> | null = null

  constructor(deps: GeminiAppHostServiceDeps) {
    this.platform = deps.platform ?? process.platform
    const dir = deps.baseDir ?? join(stateDir(), 'gemini-app-accounts')
    this.baseDir = dir
    this.store = new GeminiAppPoolStore(dir)
    this.threadStore = new GeminiAppSessionThreadStore(dir)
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
    this.drivers.register('local-windows', () => new WindowsGeminiDriver({
      resolveDefaultProxy: () => this.effectiveGlobalProxy(),
    }))
    this.drivers.register('remote-worker', () => new RemoteGeminiWorkerDriver())
    this.seedLocalDiskCaps()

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
      supportedDriverKinds: () => compatibleDriverKindsForHost(this.platform),
      onPoolMutated: () => {
        this.persist()
        this.onChanged?.()
      },
      loadSessionThreads: () => this.threadStore.load(),
      saveSessionThreads: (threads) => {
        try {
          this.threadStore.save(threads)
        } catch (err) {
          this.log?.(`[gemini-app] failed to persist session threads: ${String(err)}`, 'warn')
        }
      },
    })
  }

  /**
   * Populate instant disk-derived capabilities on boot for local Windows accounts
   * so already-signed-in profiles never flash as 未登录 while waiting for UIA probes.
   */
  private seedLocalDiskCaps(): void {
    const kind = GeminiDriverRegistry.defaultDriverKindForPlatform(this.platform)
    if (kind !== 'local-windows') return
    const driver = this.drivers.resolve(kind) as { readLocalProfileCaps?: (acc?: GeminiAppAccount) => DriverCapabilities }
    if (typeof driver.readLocalProfileCaps !== 'function') return
    this.cachedCapabilities = driver.readLocalProfileCaps(undefined)
    for (const acc of this.pool.getAccounts()) {
      if (acc.driverKind !== kind) continue
      const base = driver.readLocalProfileCaps(acc)
      const avail = acc.availableModels ?? acc.cachedUsageLimits?.availableModels
      const hydrated: DriverCapabilities = {
        ...base,
        ...(acc.cachedUsageLimits ? { usageLimits: acc.cachedUsageLimits } : {}),
        ...(avail && avail.length > 0 ? { availableModels: avail } : {}),
      }
      this.cachedAccountCapabilities.set(acc.id, hydrated)
      if (!acc.profileDir) this.cachedCapabilities = hydrated
    }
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
    if (!this.config.enabled) {
      if (this.config.active) this.config = { ...this.config, active: false }
      this.pool.clearActivePin()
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

  private warnIfDuplicateEmail(accId: string, email: string): void {
    const normalized = email.trim().toLowerCase()
    const clash = this.pool.getAccounts().find((a) => a.id !== accId && a.email?.trim().toLowerCase() === normalized)
    if (clash) {
      this.log?.(`[gemini-app] account ${accId} detected same email (${email}) as ${clash.id} (${clash.alias}) — verify isolated login`, 'warn')
    }
  }

  private async runProbeCapabilities(signal?: AbortSignal): Promise<DriverCapabilities> {
    const kind = GeminiDriverRegistry.defaultDriverKindForPlatform(this.platform)
    const driver = this.drivers.resolve(kind)
    const caps = await driver.probeCapabilities(signal)
    this.cachedCapabilities = caps
    if (caps.detectedAccountHint && /@/.test(caps.detectedAccountHint)) {
      this.cachedDetectedEmail = caps.detectedAccountHint
    } else {
      await this.detectCurrentEmail(kind, signal).catch(() => undefined)
    }
    const validIds = new Set(this.pool.getAccounts().map((a) => a.id))
    for (const cachedId of Array.from(this.cachedAccountCapabilities.keys())) {
      if (!validIds.has(cachedId)) this.cachedAccountCapabilities.delete(cachedId)
    }
    let mutated = false
    for (const acc of this.pool.getAccounts()) {
      if (acc.driverKind !== kind) continue
      let accCaps: DriverCapabilities
      if (acc.profileDir && typeof driver.probeAccount === 'function') {
        try {
          accCaps = await driver.probeAccount(acc, signal)
        } catch (err) {
          accCaps = failedIsolatedCaps(kind, err)
        }
      } else {
        accCaps = caps
      }
      const prevCaps = this.cachedAccountCapabilities.get(acc.id)
      if (accCaps.signedIn === true && accCaps.appRunning === true && typeof driver.readUsageLimits === 'function') {
        const usage = await driver.readUsageLimits(acc, signal).catch(() => null)
        if (usage) {
          const avail = usage.availableModels && usage.availableModels.length > 0
            ? usage.availableModels
            : (prevCaps?.availableModels ?? acc.availableModels)
          accCaps = {
            ...accCaps,
            usageLimits: usage,
            ...(avail && avail.length > 0 ? { availableModels: avail } : {}),
          }
          if (this.pool.setAccountProbeCache(acc.id, { usageLimits: usage, ...(avail ? { availableModels: avail } : {}) })) {
            mutated = true
          }
          if (!acc.profileDir) this.cachedCapabilities = accCaps
        }
      }
      if (!accCaps.usageLimits) {
        const fallbackUsage = prevCaps?.usageLimits ?? acc.cachedUsageLimits
        if (fallbackUsage) accCaps = { ...accCaps, usageLimits: fallbackUsage }
      }
      if (!accCaps.availableModels) {
        const fallbackModels = prevCaps?.availableModels ?? acc.availableModels ?? accCaps.usageLimits?.availableModels
        if (fallbackModels && fallbackModels.length > 0) accCaps = { ...accCaps, availableModels: fallbackModels }
      }
      if (!acc.profileDir) this.cachedCapabilities = accCaps
      this.cachedAccountCapabilities.set(acc.id, accCaps)
      if (accCaps.signedIn === true && acc.authRequired) {
        this.pool.clearAuthRequired(acc.id)
        mutated = true
      }
      if (!acc.email && accCaps.detectedAccountHint && /@/.test(accCaps.detectedAccountHint)) {
        this.warnIfDuplicateEmail(acc.id, accCaps.detectedAccountHint)
        if (this.pool.setAccountEmail(acc.id, accCaps.detectedAccountHint)) mutated = true
      }
    }
    if (mutated) {
      this.persist()
      this.onChanged?.()
    }
    return caps
  }

  async probeCapabilities(signal?: AbortSignal): Promise<DriverCapabilities> {
    if (this.inflightProbe) return this.inflightProbe
    const p = this.runProbeCapabilities(signal).finally(() => {
      if (this.inflightProbe === p) this.inflightProbe = null
    })
    this.inflightProbe = p
    return p
  }

  async launchAccount(id: string, signal?: AbortSignal): Promise<DriverCapabilities | null> {
    const acc = this.pool.getAccount(id)
    if (!acc) return null
    const driver = this.drivers.resolve(acc.driverKind)
    if (acc.profileDir && !existsSync(acc.profileDir)) {
      mkdirSync(acc.profileDir, { recursive: true })
    }
    let caps: DriverCapabilities | null = null
    if (typeof driver.launchAccount === 'function') {
      caps = await driver.launchAccount(acc, signal)
    } else {
      await driver.ensureRunning(signal, acc)
      caps = await driver.probeCapabilities(signal)
    }
    if (caps) {
      this.recordAccountCaps(acc, caps)
    }
    this.onChanged?.()
    return caps
  }

  private recordAccountCaps(acc: GeminiAppAccount, caps: DriverCapabilities): void {
    this.cachedAccountCapabilities.set(acc.id, caps)
    if (!acc.profileDir) this.cachedCapabilities = caps
    let mutated = false
    if (caps.signedIn === true && acc.authRequired) {
      this.pool.clearAuthRequired(acc.id)
      mutated = true
    }
    if (!acc.email && caps.detectedAccountHint && /@/.test(caps.detectedAccountHint)) {
      this.warnIfDuplicateEmail(acc.id, caps.detectedAccountHint)
      if (this.pool.setAccountEmail(acc.id, caps.detectedAccountHint)) mutated = true
    }
    if (mutated) this.persist()
  }

  /** Move a Windows Gemini App profile onto the isolated background desktop (`DshGeminiBg`). */
  async moveAccountToBackground(id: string, signal?: AbortSignal): Promise<DriverCapabilities | null> {
    const acc = this.pool.getAccount(id)
    if (!acc) return null
    const driver = this.drivers.resolve(acc.driverKind)
    if (typeof driver.moveToBackground !== 'function') return null
    const caps = await driver.moveToBackground(acc, signal)
    this.recordAccountCaps(acc, caps)
    this.onChanged?.()
    return caps
  }

  supportedDriverKinds(): readonly GeminiAppDriverKind[] {
    return compatibleDriverKindsForHost(this.platform)
  }

  /** Best-effort detection of the currently signed-in Gemini desktop email. */
  async detectCurrentEmail(
    driverKind = GeminiDriverRegistry.defaultDriverKindForPlatform(this.platform),
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const driver = this.drivers.resolve(driverKind)
    const timeoutController = new AbortController()
    const timer = setTimeout(() => timeoutController.abort(), 5_000)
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
    const accountCapabilities = this.cachedAccountCapabilities.size > 0
      ? Object.fromEntries(this.cachedAccountCapabilities.entries())
      : undefined
    return {
      enabled: this.config.enabled,
      active: this.config.active,
      defaultDriverKind: GeminiDriverRegistry.defaultDriverKindForPlatform(this.platform),
      ...(sysProxy ? { systemProxy: maskProxyUrl(sysProxy) } : {}),
      ...(this.cachedDetectedEmail ? { detectedEmail: this.cachedDetectedEmail } : {}),
      config: this.config,
      capabilities: this.cachedCapabilities,
      ...(accountCapabilities ? { accountCapabilities } : {}),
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
  /** True when the account is not known to be signed out (fail-closed for probed local accounts). */
  isAccountKnownSignedOut(id: string): boolean {
    const acc = this.pool.getAccount(id)
    if (!acc || acc.driverKind === 'remote-worker') return false
    const caps = this.cachedAccountCapabilities.get(id)
    if (caps) return caps.signedIn === false
    // Unprobed isolated profiles must never inherit default instance auth.
    return Boolean(acc.profileDir)
  }

  canServeAgyModel(options: { model: string; purpose?: string }): boolean {
    if (!this.config.enabled || !this.config.active) return false
    const cleanPurpose = typeof options.purpose === 'string' ? options.purpose.trim() : ''
    if (cleanPurpose !== '' && cleanPurpose !== 'chat') return false
    const cleanModel = (options.model ?? '').trim().toLowerCase()
    if (!isGeminiAppModel(cleanModel)) return false
    const driverKinds = compatibleDriverKindsForHost(this.platform)
    const now = Date.now()
    return this.pool.getAccounts().some((acc) => {
      if (!this.pool.isAccountEligible(acc, { driverKinds, now }) || this.isAccountKnownSignedOut(acc.id)) return false
      const avail = this.cachedAccountCapabilities.get(acc.id)?.availableModels ?? acc.availableModels
      return !avail || avail.length === 0 || avail.includes(cleanModel)
    })
  }

  /** True when a local-windows account without an explicit profileDir already occupies the default system profile. */
  hasDefaultLocalWindowsAccount(): boolean {
    return this.pool.getAccounts().some((a) => a.driverKind === 'local-windows' && !a.profileDir)
  }

  addAccount(
    input: Omit<AddGeminiAppAccountInput, 'id'> & { id?: string; isolatedProfile?: boolean },
  ): GeminiAppAccount {
    const id = input.id?.trim() || `gapp_${randomUUID().slice(0, 8)}`
    let profileDir = input.profileDir?.trim() || undefined
    if (input.driverKind === 'local-windows' && !profileDir) {
      const shouldIsolate = input.isolatedProfile === true
        || (input.isolatedProfile !== false && this.hasDefaultLocalWindowsAccount())
      if (shouldIsolate) {
        profileDir = join(this.baseDir, 'profiles', id)
        mkdirSync(profileDir, { recursive: true })
      }
    }
    const { isolatedProfile: _ignore, ...rest } = input
    const acc = this.pool.addAccount({ ...rest, id, ...(profileDir ? { profileDir } : {}) })
    if (acc.driverKind === 'local-windows' && profileDir) {
      // Seed an explicit signed-out capability immediately so UI never borrows
      // the default instance's signed-in status before the first probe finishes.
      this.cachedAccountCapabilities.set(acc.id, {
        platform: 'win32',
        driverKind: 'local-windows',
        taskMode: false,
        connectedFolders: false,
        backgroundDelivery: true,
        multiAccountMode: 'multi-profile',
        maxConcurrentTasks: 4,
        supportsDynamicProxy: true,
        appRunning: false,
        signedIn: false,
      })
    }
    this.persist()
    this.onChanged?.()
    return acc
  }

  removeAccount(id: string): boolean {
    const existing = this.pool.getAccount(id)
    const ok = this.pool.removeAccount(id)
    if (ok) {
      this.cachedAccountCapabilities.delete(id)
      if (existing?.profileDir) {
        const profilesRoot = resolve(this.baseDir, 'profiles')
        const target = resolve(existing.profileDir)
        if (target.startsWith(`${profilesRoot}${sep}`)) {
          try { rmSync(target, { recursive: true, force: true }) } catch (err) {
            this.log?.(`[gemini-app] failed to remove managed profile ${target}: ${String(err)}`, 'warn')
          }
        }
      }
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

  /** The Gemini family route moved back to the Antigravity OAuth pool or API Key. */
  clearActive(): void {
    this.pool.clearActivePin()
    if (!this.config.active) {
      this.persist()
      return
    }
    this.config = { ...this.config, active: false }
    this.persistConfig()
    this.persist()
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
