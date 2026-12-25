// Pure multi-account pool state machine for Gemini App (Task Mode).
// Zero Node I/O: persistence is injected or handled by an outer store.

import {
  extractGeminiAppId,
  type GeminiAppAccount,
  type GeminiAppDriverKind,
  type GeminiAppFault,
  type GeminiAppPoolData,
  type GeminiAppPoolPolicy,
  type GeminiAppUsageLimits,
} from '../../common/gemini-app-types.ts'
import type { MediaCapability } from '../../common/media-capability-types.ts'
import {
  clearCapabilityCooldown,
  isCapabilityCooling,
  setCapabilityCooldown,
} from '../media/bucket-cooldown.ts'

export interface AddGeminiAppAccountInput {
  id: string
  alias: string
  driverKind: GeminiAppDriverKind
  email?: string
  proxyUrl?: string
  workerEndpoint?: string
  profileDir?: string
  now?: number
}

export interface SelectAccountOptions {
  readonly now?: number
  readonly pinnedAccountId?: string
  readonly avoidIds?: ReadonlySet<string>
  readonly driverKind?: GeminiAppDriverKind
  readonly driverKinds?: readonly GeminiAppDriverKind[]
}

export interface FaultSettlementResult {
  readonly accountId: string
  readonly fault: GeminiAppFault
  readonly cooledDown: boolean
  readonly markedAuthRequired: boolean
  readonly rotatedToAccountId?: string
  readonly circuitTripped: boolean
}

export type AccountIneligibilityReason =
  | 'disabled'
  | 'auth_required'
  | 'cooldown'
  | 'driver_mismatch'
  | 'avoided'

export function createEmptyGeminiAppPool(policy: GeminiAppPoolPolicy = 'manual_order'): GeminiAppPoolData {
  return {
    version: 1,
    policy,
    accounts: [],
  }
}

export function explainGeminiAppIneligibility(
  acc: GeminiAppAccount,
  opts: SelectAccountOptions = {},
): AccountIneligibilityReason | null {
  const now = opts.now ?? Date.now()
  if (!acc.enabled) return 'disabled'
  if (acc.authRequired) return 'auth_required'
  if (opts.driverKind && acc.driverKind !== opts.driverKind) return 'driver_mismatch'
  if (opts.driverKinds && opts.driverKinds.length > 0 && !opts.driverKinds.includes(acc.driverKind)) {
    return 'driver_mismatch'
  }
  if (opts.avoidIds && (opts.avoidIds.has(acc.id) || opts.avoidIds.has(`gemini_app:${acc.id}`))) {
    return 'avoided'
  }
  if (acc.cooldownUntil !== undefined && acc.cooldownUntil > now) return 'cooldown'
  return null
}

export function isGeminiAppAccountEligible(acc: GeminiAppAccount, opts: SelectAccountOptions = {}): boolean {
  return explainGeminiAppIneligibility(acc, opts) === null
}

export function selectEligibleGeminiAppAccount(
  data: GeminiAppPoolData,
  opts: SelectAccountOptions = {},
): GeminiAppAccount | null {
  const now = opts.now ?? Date.now()
  const candidates = data.accounts.filter((a) => isGeminiAppAccountEligible(a, { ...opts, now }))
  if (candidates.length === 0) return null
  if (data.policy === 'least_recently_used') {
    return [...candidates].sort((a, b) => (a.lastUsedAt ?? 0) - (b.lastUsedAt ?? 0))[0] ?? null
  }
  const sticky = data.activeAccountId ? candidates.find((a) => a.id === data.activeAccountId) : undefined
  return sticky ?? candidates[0] ?? null
}

export function isGeminiAppTokenAvoided(id: string, skip: ReadonlySet<string>): boolean {
  if (skip.has(id) || skip.has(`gemini_app:${id}`)) return true
  for (const tok of skip) {
    if (extractGeminiAppId(tok) === id) return true
  }
  return false
}

export class GeminiAppPool {
  private data: GeminiAppPoolData
  private defaultCooldownMs: number

  constructor(initial?: GeminiAppPoolData, defaultCooldownMs = 15 * 60_000) {
    this.data = initial
      ? {
          version: 1,
          policy: initial.policy,
          ...(initial.activeAccountId ? { activeAccountId: initial.activeAccountId } : {}),
          ...(typeof initial.manualPinAt === 'number' ? { manualPinAt: initial.manualPinAt } : {}),
          accounts: initial.accounts.map((a) => ({ ...a })),
        }
      : createEmptyGeminiAppPool()
    this.defaultCooldownMs = defaultCooldownMs
  }

  snapshot(): GeminiAppPoolData {
    return {
      version: 1,
      policy: this.data.policy,
      ...(this.data.activeAccountId ? { activeAccountId: this.data.activeAccountId } : {}),
      ...(typeof this.data.manualPinAt === 'number' ? { manualPinAt: this.data.manualPinAt } : {}),
      accounts: this.data.accounts.map((a) => ({ ...a })),
    }
  }

  getAccounts(): readonly GeminiAppAccount[] {
    return this.data.accounts
  }

  getAccount(id: string): GeminiAppAccount | undefined {
    return this.data.accounts.find((a) => a.id === id)
  }

  getActiveAccountId(): string | undefined {
    return this.data.activeAccountId
  }

  setPolicy(policy: GeminiAppPoolPolicy): void {
    this.data.policy = policy
  }

  setDefaultCooldownMs(ms: number): void {
    if (Number.isFinite(ms) && ms > 0) this.defaultCooldownMs = ms
  }

  addAccount(input: AddGeminiAppAccountInput): GeminiAppAccount {
    if (this.getAccount(input.id)) {
      throw new Error(`gemini-app account already exists: ${input.id}`)
    }
    const account: GeminiAppAccount = {
      id: input.id,
      alias: input.alias.trim() || input.id,
      enabled: true,
      driverKind: input.driverKind,
      ...(input.email ? { email: input.email } : {}),
      ...(input.proxyUrl ? { proxyUrl: input.proxyUrl } : {}),
      ...(input.workerEndpoint ? { workerEndpoint: input.workerEndpoint } : {}),
      ...(input.profileDir ? { profileDir: input.profileDir } : {}),
      totalTasks: 0,
      successfulTasks: 0,
      failedTasks: 0,
      createdAt: input.now ?? Date.now(),
    }
    this.data.accounts.push(account)
    if (!this.data.activeAccountId) {
      this.data.activeAccountId = account.id
    }
    return account
  }

  removeAccount(id: string): boolean {
    const idx = this.data.accounts.findIndex((a) => a.id === id)
    if (idx < 0) return false
    this.data.accounts.splice(idx, 1)
    if (this.data.activeAccountId === id) {
      const next = this.data.accounts.find((a) => a.enabled && !a.authRequired)
      if (next) this.data.activeAccountId = next.id
      else delete this.data.activeAccountId
    }
    return true
  }

  setAccountEnabled(id: string, enabled: boolean): boolean {
    const acc = this.getAccount(id)
    if (!acc) return false
    acc.enabled = enabled
    if (!enabled && this.data.activeAccountId === id) {
      const next = this.data.accounts.find((a) => a.id !== id && a.enabled && !a.authRequired)
      if (next) this.data.activeAccountId = next.id
      else delete this.data.activeAccountId
    }
    return true
  }

  setAccountProxy(id: string, proxyUrl?: string): boolean {
    const acc = this.getAccount(id)
    if (!acc) return false
    const trimmed = proxyUrl?.trim()
    if (trimmed) acc.proxyUrl = trimmed
    else delete acc.proxyUrl
    return true
  }

  setAccountEmail(id: string, email?: string): boolean {
    const acc = this.getAccount(id)
    if (!acc) return false
    const trimmed = email?.trim()
    if (trimmed) {
      if (acc.email === trimmed) return false
      acc.email = trimmed
      return true
    }
    if (!acc.email) return false
    delete acc.email
    return true
  }

  setAccountProbeCache(
    id: string,
    patch: { usageLimits?: GeminiAppUsageLimits; availableModels?: readonly string[] },
  ): boolean {
    const acc = this.getAccount(id)
    if (!acc) return false
    let changed = false
    if (patch.usageLimits) {
      const prev = acc.cachedUsageLimits
      const next = patch.usageLimits
      if (
        !prev
        || prev.tier !== next.tier
        || prev.currentPercent !== next.currentPercent
        || prev.currentResetText !== next.currentResetText
        || prev.weeklyPercent !== next.weeklyPercent
        || prev.weeklyResetText !== next.weeklyResetText
      ) {
        acc.cachedUsageLimits = next
        changed = true
      }
    }
    if (patch.availableModels && patch.availableModels.length > 0) {
      const nextModels = [...patch.availableModels]
      const prevModels = acc.availableModels ?? []
      if (
        prevModels.length !== nextModels.length
        || prevModels.some((m, i) => m !== nextModels[i])
      ) {
        acc.availableModels = nextModels
        changed = true
      }
    }
    return changed
  }

  setActiveAccount(id: string, now = Date.now()): boolean {
    const acc = this.getAccount(id)
    if (!acc || !acc.enabled) return false
    this.data.activeAccountId = id
    this.data.manualPinAt = now
    return true
  }

  clearActivePin(): void {
    delete this.data.manualPinAt
  }

  reorderAccounts(ids: readonly string[]): boolean {
    const byId = new Map(this.data.accounts.map((a) => [a.id, a]))
    const next: GeminiAppAccount[] = []
    for (const id of ids) {
      const acc = byId.get(id)
      if (acc) {
        next.push(acc)
        byId.delete(id)
      }
    }
    for (const remaining of byId.values()) next.push(remaining)
    this.data.accounts = next
    return true
  }

  explainIneligibility(
    acc: GeminiAppAccount,
    opts: SelectAccountOptions = {},
  ): AccountIneligibilityReason | null {
    return explainGeminiAppIneligibility(acc, opts)
  }

  isAccountEligible(acc: GeminiAppAccount, opts: SelectAccountOptions = {}): boolean {
    return isGeminiAppAccountEligible(acc, opts)
  }

  /** Eligibility check scoped to a specific media/research capability bucket (never moves activeAccountId). */
  isAccountEligibleForCapability(
    acc: GeminiAppAccount,
    capability: MediaCapability,
    opts: SelectAccountOptions = {},
  ): boolean {
    const now = opts.now ?? Date.now()
    if (!this.isAccountEligible(acc, { ...opts, now })) return false
    return !isCapabilityCooling(acc.capabilityCooldowns, capability, now)
  }

  /** Local rotation selector for media/research runs: NEVER mutates `activeAccountId`. */
  selectAccountForCapability(
    capability: MediaCapability,
    opts: SelectAccountOptions = {},
  ): GeminiAppAccount | null {
    const now = opts.now ?? Date.now()
    const candidates = this.data.accounts.filter((a) =>
      this.isAccountEligibleForCapability(a, capability, { ...opts, now }),
    )
    if (candidates.length === 0) return null
    if (this.data.policy === 'least_recently_used') {
      return [...candidates].sort((a, b) => (a.lastUsedAt ?? 0) - (b.lastUsedAt ?? 0))[0] ?? null
    }
    const sticky = this.data.activeAccountId
      ? candidates.find((a) => a.id === this.data.activeAccountId)
      : undefined
    return sticky ?? candidates[0] ?? null
  }

  /** Cool down ONLY one capability bucket on an account without touching Task chat availability. */
  recordCapabilityCooldown(
    id: string,
    capability: MediaCapability,
    durationMs: number,
    reason?: string,
    unsupported = false,
    now = Date.now(),
  ): boolean {
    const acc = this.getAccount(id)
    if (!acc) return false
    const ms = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : this.defaultCooldownMs
    acc.capabilityCooldowns = setCapabilityCooldown(acc.capabilityCooldowns, capability, now + ms, reason, unsupported)
    return true
  }

  clearCapabilityCooldown(id: string, capability?: MediaCapability): boolean {
    const acc = this.getAccount(id)
    if (!acc || !acc.capabilityCooldowns) return false
    const next = clearCapabilityCooldown(acc.capabilityCooldowns, capability)
    if (next) acc.capabilityCooldowns = next
    else delete acc.capabilityCooldowns
    return true
  }

  selectAccount(opts: SelectAccountOptions = {}): GeminiAppAccount | null {
    const now = opts.now ?? Date.now()
    if (opts.pinnedAccountId) {
      const pinned = this.getAccount(opts.pinnedAccountId)
      if (!pinned || !pinned.enabled || pinned.authRequired) return null
      if (opts.driverKind && pinned.driverKind !== opts.driverKind) return null
      if (opts.driverKinds && opts.driverKinds.length > 0 && !opts.driverKinds.includes(pinned.driverKind)) {
        return null
      }
      return pinned
    }

    const candidates = this.data.accounts.filter((a) => this.isAccountEligible(a, { ...opts, now }))
    if (candidates.length === 0) return null

    if (this.data.policy === 'least_recently_used') {
      const sorted = [...candidates].sort((a, b) => (a.lastUsedAt ?? 0) - (b.lastUsedAt ?? 0))
      const chosen = sorted[0]!
      this.data.activeAccountId = chosen.id
      return chosen
    }

    // manual_order: sticky to activeAccountId while eligible, otherwise first eligible in order.
    const sticky = this.data.activeAccountId
      ? candidates.find((a) => a.id === this.data.activeAccountId)
      : undefined
    const chosen = sticky ?? candidates[0]!
    this.data.activeAccountId = chosen.id
    return chosen
  }

  recordSuccess(id: string, now = Date.now()): void {
    const acc = this.getAccount(id)
    if (!acc) return
    acc.totalTasks += 1
    acc.successfulTasks += 1
    acc.lastUsedAt = now
    delete acc.cooldownUntil
    delete acc.cooldownReason
  }

  /**
   * Settle a task fault strictly according to its scope:
   * - `environment`: trips circuit, never cools down or rotates healthy accounts.
   * - `takeover`: pauses for user confirmation, never counts as failure.
   * - `account`: cools down or marks authRequired, then rotates active pointer.
   * - `transient`: increments failure counter without cooling down or rotating.
   */
  recordFault(id: string, fault: GeminiAppFault, now = Date.now()): FaultSettlementResult {
    const acc = this.getAccount(id)
    if (!acc) {
      return {
        accountId: id,
        fault,
        cooledDown: false,
        markedAuthRequired: false,
        circuitTripped: fault.scope === 'environment',
      }
    }

    if (fault.scope === 'takeover') {
      return {
        accountId: id,
        fault,
        cooledDown: false,
        markedAuthRequired: false,
        circuitTripped: false,
      }
    }

    if (fault.scope === 'environment') {
      return {
        accountId: id,
        fault,
        cooledDown: false,
        markedAuthRequired: false,
        circuitTripped: true,
      }
    }

    acc.totalTasks += 1
    acc.failedTasks += 1
    acc.lastFailureAt = now

    if (fault.scope === 'transient') {
      return {
        accountId: id,
        fault,
        cooledDown: false,
        markedAuthRequired: false,
        circuitTripped: false,
      }
    }

    let cooledDown = false
    let markedAuthRequired = false
    if (fault.code === 'AUTH_REQUIRED') {
      acc.authRequired = true
      acc.authRequiredReason = fault.message
      markedAuthRequired = true
    } else {
      const duration = fault.retryAfterMs && fault.retryAfterMs > 0
        ? fault.retryAfterMs
        : this.defaultCooldownMs
      acc.cooldownUntil = now + duration
      acc.cooldownReason = fault.message
      cooledDown = true
    }

    const next = this.selectAccount({ now, avoidIds: new Set([id]) })
    return {
      accountId: id,
      fault,
      cooledDown,
      markedAuthRequired,
      ...(next ? { rotatedToAccountId: next.id } : {}),
      circuitTripped: false,
    }
  }

  clearCooldown(id?: string): void {
    for (const acc of this.data.accounts) {
      if (id && acc.id !== id) continue
      delete acc.cooldownUntil
      delete acc.cooldownReason
      delete acc.capabilityCooldowns
    }
  }

  clearAuthRequired(id: string): boolean {
    const acc = this.getAccount(id)
    if (!acc) return false
    delete acc.authRequired
    delete acc.authRequiredReason
    return true
  }

  earliestResetMs(now = Date.now()): number | null {
    let earliest: number | null = null
    for (const acc of this.data.accounts) {
      if (!acc.enabled || acc.authRequired) continue
      if (acc.cooldownUntil === undefined || acc.cooldownUntil <= now) return 0
      const delta = acc.cooldownUntil - now
      if (earliest === null || delta < earliest) earliest = delta
    }
    return earliest
  }
}
