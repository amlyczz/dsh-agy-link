// Multi-key Gemini Developer API Key pool manager (`0o600` persisted in
// `<stateDir>/gemini-api-keys.json` with transparent compatibility for legacy
// single-key `<stateDir>/gemini-api-key.secret`).
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomicSync } from '../common/atomic-write.ts'
import { stateDir } from '../common/config.ts'
import { redactSecretsInText } from '../common/proxy-validate.ts'
import {
  GEMINI_KEY_ACCOUNT_ID,
  extractGeminiKeyId,
  geminiKeyAccountId,
  type GeminiKeyPoolView,
} from '../common/routing-types.ts'
import type { ManagedAccount } from '../common/pool-types.ts'
import {
  buildGeminiKeyPoolView,
  emptyGeminiKeyPool,
  geminiKeyCooldownUntil,
  nextGeminiKeyAfter,
  selectEligibleGeminiKey,
  selectEligibleGeminiKeyForCapability,
  type StoredGeminiKey,
  type StoredGeminiKeyPool,
} from '../domain/keys/selection.ts'
import type { MediaCapability } from '../common/media-capability-types.ts'
import {
  clearCapabilityCooldown,
  normalizeCapabilityCooldowns,
  setCapabilityCooldown,
} from '../domain/media/bucket-cooldown.ts'
import {
  ensureGeminiKeyHome,
  geminiKeySecretPath,
  maskGeminiApiKey,
  readGeminiApiKey,
} from './gemini-key-store.ts'

const KEY_POOL_FILENAME = 'gemini-api-keys.json'

export function geminiKeyPoolPath(baseDir = stateDir()): string {
  return join(baseDir, KEY_POOL_FILENAME)
}

function fileMtimeMs(file: string): number {
  try {
    return existsSync(file) ? statSync(file).mtimeMs : -1
  } catch {
    return -1
  }
}

function normalizeStoredKey(raw: unknown): StoredGeminiKey | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const id = typeof r.id === 'string' ? r.id.trim() : ''
  const apiKey = typeof r.apiKey === 'string' ? r.apiKey.trim() : ''
  if (id === '' || apiKey === '' || /[\r\n\0]/.test(apiKey)) return null
  const alias = typeof r.alias === 'string' && r.alias.trim() !== '' ? r.alias.trim() : (id === GEMINI_KEY_ACCOUNT_ID ? 'Gemini Key' : id)
  const capCooldowns = normalizeCapabilityCooldowns(r.capabilityCooldowns)
  return {
    id,
    alias,
    apiKey,
    ...(typeof r.baseUrl === 'string' && r.baseUrl.trim() !== '' ? { baseUrl: r.baseUrl.trim() } : {}),
    ...(typeof r.proxyUrl === 'string' && r.proxyUrl.trim() !== '' ? { proxyUrl: r.proxyUrl.trim() } : {}),
    enabled: typeof r.enabled === 'boolean' ? r.enabled : true,
    createdAt: typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : 0,
    ...(typeof r.lastUsedAt === 'number' && Number.isFinite(r.lastUsedAt) ? { lastUsedAt: r.lastUsedAt } : {}),
    ...(typeof r.cooldownUntil === 'number' && Number.isFinite(r.cooldownUntil) ? { cooldownUntil: r.cooldownUntil } : {}),
    ...(typeof r.cooldownReason === 'string' ? { cooldownReason: r.cooldownReason } : {}),
    ...(capCooldowns ? { capabilityCooldowns: capCooldowns } : {}),
    ...(typeof r.consecutiveFailures === 'number' ? { consecutiveFailures: r.consecutiveFailures } : {}),
    ...(r.authInvalid === true ? { authInvalid: true } : {}),
    ...(typeof r.authError === 'string' ? { authError: r.authError } : {}),
  }
}

function readPoolFileRaw(file: string): StoredGeminiKeyPool | null {
  try {
    if (!existsSync(file)) return null
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.keys)) return null
    const keys: StoredGeminiKey[] = []
    const seen = new Set<string>()
    for (const item of parsed.keys) {
      const k = normalizeStoredKey(item)
      if (!k || seen.has(k.id)) continue
      seen.add(k.id)
      keys.push(k)
    }
    const activeKeyId = typeof parsed.activeKeyId === 'string' && seen.has(parsed.activeKeyId) ? parsed.activeKeyId : undefined
    const manualPinAt = typeof parsed.manualPinAt === 'number' && Number.isFinite(parsed.manualPinAt) ? parsed.manualPinAt : undefined
    return { version: 1, ...(activeKeyId ? { activeKeyId } : {}), ...(manualPinAt !== undefined ? { manualPinAt } : {}), keys }
  } catch {
    return null
  }
}

/**
 * Read a read-only snapshot of the multi-key pool (or legacy `.secret` file).
 * Safe to call without an instantiated `GeminiKeyPoolManager` (e.g. unit tests).
 */
export function readGeminiKeyPoolSnapshot(baseDir = stateDir()): StoredGeminiKeyPool {
  const poolFile = geminiKeyPoolPath(baseDir)
  const secretFile = geminiKeySecretPath(baseDir)
  const fromFile = readPoolFileRaw(poolFile)
  const legacyKey = readGeminiApiKey(baseDir)
  const poolMtime = fileMtimeMs(poolFile)
  const secretMtime = fileMtimeMs(secretFile)

  if (fromFile !== null) {
    // Only adopt legacy .secret when its content actually differs from the stored key.
    if (legacyKey !== '' && secretMtime > poolMtime) {
      const cloned: StoredGeminiKeyPool = { ...fromFile, keys: fromFile.keys.map((k) => ({ ...k })) }
      const idx = cloned.keys.findIndex((k) => k.id === GEMINI_KEY_ACCOUNT_ID)
      if (idx >= 0) {
        if (cloned.keys[idx]!.apiKey !== legacyKey) {
          cloned.keys[idx] = { ...cloned.keys[idx]!, apiKey: legacyKey, enabled: true }
          delete cloned.keys[idx]!.authInvalid
          delete cloned.keys[idx]!.authError
          return cloned
        }
      } else {
        cloned.keys.unshift({ id: GEMINI_KEY_ACCOUNT_ID, alias: 'Gemini Key', apiKey: legacyKey, enabled: true, createdAt: Date.now() })
        return cloned
      }
    }
    return fromFile
  }

  if (legacyKey !== '') {
    return {
      version: 1,
      activeKeyId: GEMINI_KEY_ACCOUNT_ID,
      keys: [{ id: GEMINI_KEY_ACCOUNT_ID, alias: 'Gemini Key', apiKey: legacyKey, enabled: true, createdAt: 0 }],
    }
  }
  return emptyGeminiKeyPool()
}

function keyFingerprint(apiKey: string, baseUrl: string): string {
  return createHash('sha256').update(`${apiKey}|${baseUrl}`).digest('hex').slice(0, 8)
}

export class GeminiKeyPoolManager {
  private readonly dirOverride: string | undefined
  private data: StoredGeminiKeyPool
  private lastPoolMtime = -1
  private lastSecretMtime = -1
  onChange?: () => void
  onKeyChanged?: (accountId: string) => void
  onKeyRemoved?: (accountId: string) => void

  constructor(baseDir?: string) {
    this.dirOverride = baseDir
    this.data = this.reloadFromDisk()
  }

  private resolveBaseDir(): string {
    return this.dirOverride ?? stateDir()
  }

  private reloadFromDisk(): StoredGeminiKeyPool {
    const baseDir = this.resolveBaseDir()
    this.lastPoolMtime = fileMtimeMs(geminiKeyPoolPath(baseDir))
    this.lastSecretMtime = fileMtimeMs(geminiKeySecretPath(baseDir))
    this.data = readGeminiKeyPoolSnapshot(baseDir)
    return this.data
  }

  private ensureFresh(): StoredGeminiKeyPool {
    const baseDir = this.resolveBaseDir()
    const poolMtime = fileMtimeMs(geminiKeyPoolPath(baseDir))
    const secretMtime = fileMtimeMs(geminiKeySecretPath(baseDir))
    if (poolMtime !== this.lastPoolMtime || secretMtime !== this.lastSecretMtime) {
      return this.reloadFromDisk()
    }
    return this.data
  }

  private persist(): void {
    const baseDir = this.resolveBaseDir()
    const poolFile = geminiKeyPoolPath(baseDir)
    // Sync legacy .secret ONLY when its content differs, and BEFORE writing poolFile
    // so poolMtime >= secretMtime prevents stale resurrection on reload.
    const legacyEntry = this.data.keys.find((k) => k.id === GEMINI_KEY_ACCOUNT_ID)
    const secretFile = geminiKeySecretPath(baseDir)
    if (legacyEntry) {
      const wantSecret = legacyEntry.apiKey + '\n'
      let curSecret = ''
      try {
        curSecret = existsSync(secretFile) ? readFileSync(secretFile, 'utf8') : ''
      } catch { /* rewrite below */ }
      if (curSecret !== wantSecret) writeFileAtomicSync(secretFile, wantSecret, 0o600)
    } else if (existsSync(secretFile)) {
      try { rmSync(secretFile, { force: true }) } catch { /* best-effort */ }
    }
    writeFileAtomicSync(poolFile, JSON.stringify(this.data, null, 2) + '\n', 0o600)
    this.lastPoolMtime = fileMtimeMs(poolFile)
    this.lastSecretMtime = fileMtimeMs(secretFile)
    this.onChange?.()
  }

  getPool(): StoredGeminiKeyPool {
    const p = this.ensureFresh()
    return { ...p, keys: p.keys.map((k) => ({ ...k })) }
  }

  getPublicView(now = Date.now()): GeminiKeyPoolView {
    return buildGeminiKeyPoolView(this.ensureFresh(), maskGeminiApiKey, now)
  }

  getKey(id: string): StoredGeminiKey | undefined {
    const target = extractGeminiKeyId(id) ?? id
    const found = this.ensureFresh().keys.find((k) => k.id === id || k.id === target)
    return found ? { ...found } : undefined
  }

  getKeyByAccountId(accountId?: string): StoredGeminiKey | undefined {
    const id = extractGeminiKeyId(accountId)
    return id ? this.getKey(id) : undefined
  }

  hasConfiguredKey(): boolean {
    return this.ensureFresh().keys.some((k) => k.apiKey.trim() !== '')
  }

  hasEnabledKey(): boolean {
    return this.ensureFresh().keys.some((k) => k.enabled && k.apiKey.trim() !== '')
  }

  selectKey(now = Date.now(), avoidAccountIds?: readonly string[]): StoredGeminiKey | undefined {
    const picked = selectEligibleGeminiKey(this.ensureFresh(), now, avoidAccountIds)
    return picked ? { ...picked } : undefined
  }

  /** Local rotation selector for media/research calls: NEVER mutates chat activeKeyId. */
  selectKeyForCapability(
    capability: MediaCapability,
    now = Date.now(),
    avoidAccountIds?: readonly string[],
  ): StoredGeminiKey | undefined {
    const picked = selectEligibleGeminiKeyForCapability(this.ensureFresh(), capability, now, avoidAccountIds)
    return picked ? { ...picked } : undefined
  }

  /** Record a capability-scoped cooldown or unsupported marker without affecting chat routing. */
  recordCapabilityCooldown(
    idOrAccId: string,
    capability: MediaCapability,
    durationMs: number,
    reason: string,
    unsupported = false,
  ): void {
    this.ensureFresh()
    const targetId = extractGeminiKeyId(idOrAccId) ?? idOrAccId
    const entry = this.data.keys.find((k) => k.id === idOrAccId || k.id === targetId)
    if (!entry) return
    const ms = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 15 * 60_000
    const safeReason = redactSecretsInText(reason).slice(0, 240)
    entry.capabilityCooldowns = setCapabilityCooldown(entry.capabilityCooldowns, capability, Date.now() + ms, safeReason, unsupported)
    this.persist()
  }

  recordCapabilitySuccess(idOrAccId: string, capability: MediaCapability): void {
    this.ensureFresh()
    const targetId = extractGeminiKeyId(idOrAccId) ?? idOrAccId
    const entry = this.data.keys.find((k) => k.id === idOrAccId || k.id === targetId)
    if (!entry) return
    entry.lastUsedAt = Date.now()
    const next = clearCapabilityCooldown(entry.capabilityCooldowns, capability)
    if (next) entry.capabilityCooldowns = next
    else delete entry.capabilityCooldowns
    this.persist()
  }

  resolveCredentials(accountId?: string, globalBaseUrl = ''): {
    keyId: string
    apiKey: string
    baseUrl: string
    fingerprint: string
  } | null {
    const pool = this.ensureFresh()
    let key: StoredGeminiKey | undefined
    if (accountId) {
      const target = this.getKeyByAccountId(accountId)
      if (target) {
        key = target
      } else {
        const rawId = extractGeminiKeyId(accountId) ?? accountId
        if (rawId !== GEMINI_KEY_ACCOUNT_ID) return null
      }
    }
    if (!key) key = selectEligibleGeminiKey(pool, Date.now()) ?? pool.keys.find((k) => k.enabled)
    if (!key || key.apiKey.trim() === '') return null
    const baseUrl = (key.baseUrl ?? '').trim() || globalBaseUrl.trim()
    return {
      keyId: key.id,
      apiKey: key.apiKey,
      baseUrl,
      fingerprint: keyFingerprint(key.apiKey, baseUrl),
    }
  }

  buildAccountForKey(key: StoredGeminiKey, globalProxy?: string): ManagedAccount {
    const accId = geminiKeyAccountId(key.id)
    const dir = ensureGeminiKeyHome(this.resolveBaseDir(), key.id)
    const proxy = (key.proxyUrl ?? '').trim() || (globalProxy ?? '').trim()
    return {
      id: accId,
      alias: key.alias || (key.id === GEMINI_KEY_ACCOUNT_ID ? 'Gemini Key' : key.id),
      dir,
      enabled: key.enabled,
      systemHome: false,
      quotas: {},
      cooldowns: {},
      createdAt: key.createdAt,
      ...(proxy !== '' ? { proxyUrl: proxy } : {}),
    }
  }

  markActive(keyId: string): boolean {
    const pool = this.ensureFresh()
    if (!pool.keys.some((k) => k.id === keyId)) return false
    if (pool.activeKeyId === keyId) return false
    this.data.activeKeyId = keyId
    this.persist()
    return true
  }

  addKey(input: { apiKey: string; alias?: string; baseUrl?: string; proxyUrl?: string; enabled?: boolean; id?: string }): StoredGeminiKey {
    this.ensureFresh()
    for (const [label, val] of [['id', input.id], ['alias', input.alias], ['baseUrl', input.baseUrl], ['proxyUrl', input.proxyUrl]] as const) {
      if (typeof val === 'string' && /[\r\n\0]/.test(val)) throw new Error(`Gemini Key ${label} must not contain control characters`)
    }
    const apiKey = input.apiKey.trim()
    if (apiKey === '') throw new Error('Gemini API key must not be empty')
    if (/[\r\n\0]/.test(apiKey)) throw new Error('Gemini API key must not contain control characters')
    const rawId = input.id?.trim()
    const id = rawId && rawId !== '' ? (extractGeminiKeyId(rawId) ?? rawId) : (this.data.keys.length === 0 ? GEMINI_KEY_ACCOUNT_ID : `gkey_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`)
    const existingIdx = this.data.keys.findIndex((k) => k.id === id)
    const count = this.data.keys.length + 1
    const entry: StoredGeminiKey = {
      id,
      alias: input.alias?.trim() || (id === GEMINI_KEY_ACCOUNT_ID && count === 1 ? 'Gemini Key' : `Gemini Key ${count}`),
      apiKey,
      ...(input.baseUrl?.trim() ? { baseUrl: input.baseUrl.trim() } : {}),
      ...(input.proxyUrl?.trim() ? { proxyUrl: input.proxyUrl.trim() } : {}),
      enabled: input.enabled ?? true,
      createdAt: Date.now(),
    }
    if (existingIdx >= 0) this.data.keys[existingIdx] = entry
    else this.data.keys.push(entry)
    if (!this.data.activeKeyId && entry.enabled) this.data.activeKeyId = entry.id
    ensureGeminiKeyHome(this.resolveBaseDir(), entry.id)
    this.persist()
    this.onKeyChanged?.(geminiKeyAccountId(entry.id))
    return { ...entry }
  }

  updateKey(id: string, patch: { apiKey?: string; alias?: string; baseUrl?: string; proxyUrl?: string; enabled?: boolean }): StoredGeminiKey | null {
    this.ensureFresh()
    for (const [label, val] of [['alias', patch.alias], ['baseUrl', patch.baseUrl], ['proxyUrl', patch.proxyUrl]] as const) {
      if (typeof val === 'string' && /[\r\n\0]/.test(val)) throw new Error(`Gemini Key ${label} must not contain control characters`)
    }
    const targetId = extractGeminiKeyId(id) ?? id
    const entry = this.data.keys.find((k) => k.id === id || k.id === targetId)
    if (!entry) return null
    let credsChanged = false
    if (patch.apiKey !== undefined && patch.apiKey.trim() !== '') {
      const clean = patch.apiKey.trim()
      if (/[\r\n\0]/.test(clean)) throw new Error('Gemini API key must not contain control characters')
      if (clean !== entry.apiKey) {
        entry.apiKey = clean
        delete entry.authInvalid
        delete entry.authError
        delete entry.cooldownUntil
        delete entry.cooldownReason
        delete entry.consecutiveFailures
        credsChanged = true
      }
    }
    if (patch.alias !== undefined && patch.alias.trim() !== '') entry.alias = patch.alias.trim()
    if (patch.baseUrl !== undefined) {
      const nextBase = patch.baseUrl.trim()
      if ((entry.baseUrl ?? '') !== nextBase) credsChanged = true
      if (nextBase === '') delete entry.baseUrl
      else entry.baseUrl = nextBase
    }
    if (patch.proxyUrl !== undefined) {
      const nextProxy = patch.proxyUrl.trim()
      if ((entry.proxyUrl ?? '') !== nextProxy) credsChanged = true
      if (nextProxy === '') delete entry.proxyUrl
      else entry.proxyUrl = nextProxy
    }
    if (patch.enabled !== undefined) {
      entry.enabled = patch.enabled
      if (!patch.enabled && this.data.activeKeyId === entry.id) {
        delete this.data.manualPinAt
        this.data.activeKeyId = this.data.keys.find((k) => k.id !== entry.id && k.enabled)?.id
      } else if (patch.enabled && !this.data.activeKeyId && !entry.authInvalid) {
        this.data.activeKeyId = entry.id
      }
    }
    this.persist()
    if (credsChanged || patch.enabled === false) {
      this.onKeyChanged?.(geminiKeyAccountId(entry.id))
    }
    return { ...entry }
  }

  removeKey(id: string): boolean {
    this.ensureFresh()
    const targetId = extractGeminiKeyId(id) ?? id
    const idx = this.data.keys.findIndex((k) => k.id === id || k.id === targetId)
    if (idx === -1) return false
    const [removed] = this.data.keys.splice(idx, 1)
    if (removed && this.data.activeKeyId === removed.id) {
      delete this.data.manualPinAt
      this.data.activeKeyId = this.data.keys.find((k) => k.enabled)?.id
    }
    this.persist()
    if (removed) this.onKeyRemoved?.(geminiKeyAccountId(removed.id))
    return true
  }

  clearAllKeys(): void {
    this.ensureFresh()
    const removedIds = this.data.keys.map((k) => geminiKeyAccountId(k.id))
    this.data = emptyGeminiKeyPool()
    this.persist()
    for (const accId of removedIds) this.onKeyRemoved?.(accId)
  }

  setActiveKey(id: string): boolean {
    const pool = this.ensureFresh()
    const targetId = extractGeminiKeyId(id) ?? id
    const entry = pool.keys.find((k) => k.id === id || k.id === targetId)
    if (!entry || !entry.enabled || entry.authInvalid) return false
    this.data.activeKeyId = entry.id
    this.data.manualPinAt = Date.now()
    this.persist()
    return true
  }

  clearActivePin(): void {
    this.ensureFresh()
    if (this.data.activeKeyId === undefined && this.data.manualPinAt === undefined) return
    delete this.data.activeKeyId
    delete this.data.manualPinAt
    this.persist()
  }

  reorderKeys(ids: readonly string[]): boolean {
    this.ensureFresh()
    const map = new Map(this.data.keys.map((k) => [k.id, k]))
    const next: StoredGeminiKey[] = []
    for (const rawId of ids) {
      const targetId = extractGeminiKeyId(rawId.trim()) ?? rawId.trim()
      const k = map.get(rawId) ?? map.get(targetId)
      if (k) {
        next.push(k)
        map.delete(k.id)
      }
    }
    for (const rem of map.values()) next.push(rem)
    this.data.keys = next
    delete this.data.activeKeyId
    delete this.data.manualPinAt
    this.persist()
    return true
  }

  recordSuccess(idOrAccId: string): void {
    this.ensureFresh()
    const targetId = extractGeminiKeyId(idOrAccId) ?? idOrAccId
    const entry = this.data.keys.find((k) => k.id === idOrAccId || k.id === targetId)
    if (!entry) return
    entry.lastUsedAt = Date.now()
    delete entry.cooldownUntil
    delete entry.cooldownReason
    delete entry.consecutiveFailures
    delete entry.authInvalid
    delete entry.authError
    this.persist()
  }

  recordFailure(idOrAccId: string, reason: string, serverResetTime?: string): string | null {
    this.ensureFresh()
    const targetId = extractGeminiKeyId(idOrAccId) ?? idOrAccId
    const entry = this.data.keys.find((k) => k.id === idOrAccId || k.id === targetId)
    if (!entry) return null
    const now = Date.now()
    const failures = (entry.consecutiveFailures ?? 0) + 1
    entry.consecutiveFailures = failures
    entry.cooldownUntil = geminiKeyCooldownUntil(failures, serverResetTime, now)
    entry.cooldownReason = redactSecretsInText(reason).slice(0, 240)
    const nextId = this.advanceKeyInternal(entry.id, now)
    this.persist()
    return nextId
  }

  markAuthInvalid(idOrAccId: string, reason: string): string | null {
    this.ensureFresh()
    const targetId = extractGeminiKeyId(idOrAccId) ?? idOrAccId
    const entry = this.data.keys.find((k) => k.id === idOrAccId || k.id === targetId)
    if (!entry) return null
    entry.authInvalid = true
    entry.authError = redactSecretsInText(reason).slice(0, 240)
    const nextId = this.advanceKeyInternal(entry.id, Date.now())
    this.persist()
    return nextId
  }

  advanceKey(fromIdOrAccId: string): string | null {
    this.ensureFresh()
    const targetId = extractGeminiKeyId(fromIdOrAccId) ?? fromIdOrAccId
    const nextId = this.advanceKeyInternal(targetId, Date.now())
    if (nextId !== null) this.persist()
    return nextId
  }

  private advanceKeyInternal(fromId: string, now: number): string | null {
    // Concurrent manual pin guard: do not clobber if user already pinned another eligible key.
    const curId = this.data.activeKeyId
    if (curId && curId !== fromId) {
      const cur = this.data.keys.find((k) => k.id === curId)
      if (cur && cur.enabled && !cur.authInvalid && !(cur.cooldownUntil && cur.cooldownUntil > now)) {
        return cur.id
      }
    }
    const next = nextGeminiKeyAfter(this.data, fromId, now)
    if (next) {
      this.data.activeKeyId = next.id
      return next.id
    }
    return null
  }

  clearCooldown(idOrAccId?: string): void {
    this.ensureFresh()
    const targetId = idOrAccId ? (extractGeminiKeyId(idOrAccId) ?? idOrAccId) : undefined
    let changed = false
    for (const k of this.data.keys) {
      if (targetId && k.id !== idOrAccId && k.id !== targetId) continue
      if (k.cooldownUntil !== undefined || k.cooldownReason !== undefined || k.capabilityCooldowns !== undefined || k.consecutiveFailures !== undefined || k.authInvalid || k.authError) {
        delete k.cooldownUntil
        delete k.cooldownReason
        delete k.capabilityCooldowns
        delete k.consecutiveFailures
        delete k.authInvalid
        delete k.authError
        changed = true
      }
    }
    if (changed) this.persist()
  }
}
