// Durable atomic persistence for GeminiAppPool (pool.json + .bak recovery).

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomicSync } from '../../common/atomic-write.ts'
import {
  DEFAULT_GEMINI_APP_CONFIG,
  type GeminiAppConfig,
  type GeminiAppPoolData,
} from '../../common/gemini-app-types.ts'
import { createEmptyGeminiAppPool } from '../../domain/gemini-app/pool.ts'
import { normalizeCapabilityCooldowns } from '../../domain/media/bucket-cooldown.ts'

export interface GeminiAppPoolLoadResult {
  readonly data: GeminiAppPoolData
  readonly recoveredFromBackup: boolean
}

function parsePoolJson(raw: string): GeminiAppPoolData | null {
  const parsed = JSON.parse(raw) as Partial<GeminiAppPoolData> | null
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.accounts)) return null
  return {
    version: 1,
    policy: parsed.policy === 'least_recently_used' ? 'least_recently_used' : 'manual_order',
    ...(typeof parsed.activeAccountId === 'string' ? { activeAccountId: parsed.activeAccountId } : {}),
    ...(typeof parsed.manualPinAt === 'number' && Number.isFinite(parsed.manualPinAt) ? { manualPinAt: parsed.manualPinAt } : {}),
    accounts: parsed.accounts.map((a) => {
      const normalized = normalizeCapabilityCooldowns(a.capabilityCooldowns)
      const copy = { ...a }
      if (normalized) copy.capabilityCooldowns = normalized
      else delete copy.capabilityCooldowns
      return copy
    }),
  }
}

function parseConfigJson(raw: string): GeminiAppConfig | null {
  const parsed = JSON.parse(raw) as Partial<GeminiAppConfig> | null
  if (!parsed || typeof parsed !== 'object') return null
  return {
    enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : DEFAULT_GEMINI_APP_CONFIG.enabled,
    active: typeof parsed.active === 'boolean' ? parsed.active : DEFAULT_GEMINI_APP_CONFIG.active,
    poolPolicy:
      parsed.poolPolicy === 'least_recently_used' || parsed.poolPolicy === 'manual_order'
        ? parsed.poolPolicy
        : DEFAULT_GEMINI_APP_CONFIG.poolPolicy,
    dispatchTimeoutMs:
      typeof parsed.dispatchTimeoutMs === 'number' && parsed.dispatchTimeoutMs > 0
        ? parsed.dispatchTimeoutMs
        : DEFAULT_GEMINI_APP_CONFIG.dispatchTimeoutMs,
    slotWaitTimeoutMs:
      typeof parsed.slotWaitTimeoutMs === 'number' && parsed.slotWaitTimeoutMs > 0
        ? parsed.slotWaitTimeoutMs
        : DEFAULT_GEMINI_APP_CONFIG.slotWaitTimeoutMs,
    defaultCooldownMs:
      typeof parsed.defaultCooldownMs === 'number' && parsed.defaultCooldownMs > 0
        ? parsed.defaultCooldownMs
        : DEFAULT_GEMINI_APP_CONFIG.defaultCooldownMs,
    maxConcurrentPerAccount:
      typeof parsed.maxConcurrentPerAccount === 'number' && parsed.maxConcurrentPerAccount >= 1
        ? Math.min(15, Math.floor(parsed.maxConcurrentPerAccount))
        : DEFAULT_GEMINI_APP_CONFIG.maxConcurrentPerAccount,
    ...(typeof parsed.taskIdleTimeoutMs === 'number' && parsed.taskIdleTimeoutMs > 0
      ? { taskIdleTimeoutMs: parsed.taskIdleTimeoutMs }
      : { taskIdleTimeoutMs: DEFAULT_GEMINI_APP_CONFIG.taskIdleTimeoutMs }),
    ...(typeof parsed.dynamicProxyPort === 'number' && parsed.dynamicProxyPort >= 0 && parsed.dynamicProxyPort <= 65535
      ? { dynamicProxyPort: Math.floor(parsed.dynamicProxyPort) }
      : {}),
  }
}

export class GeminiAppPoolStore {
  readonly filePath: string
  readonly backupPath: string
  readonly configPath: string

  constructor(baseDir: string) {
    this.filePath = join(baseDir, 'pool.json')
    this.backupPath = join(baseDir, 'pool.json.bak')
    this.configPath = join(baseDir, 'config.json')
  }

  load(): GeminiAppPoolLoadResult {
    const primary = this.tryRead(this.filePath)
    if (primary) return { data: primary, recoveredFromBackup: false }
    const backup = this.tryRead(this.backupPath)
    if (backup) return { data: backup, recoveredFromBackup: true }
    return { data: createEmptyGeminiAppPool(), recoveredFromBackup: false }
  }

  save(data: GeminiAppPoolData): void {
    const payload = JSON.stringify(data, null, 2) + '\n'
    writeFileAtomicSync(this.filePath, payload, 0o600)
    writeFileAtomicSync(this.backupPath, payload, 0o600)
  }

  loadConfig(): GeminiAppConfig {
    if (!existsSync(this.configPath)) return { ...DEFAULT_GEMINI_APP_CONFIG }
    try {
      return parseConfigJson(readFileSync(this.configPath, 'utf8')) ?? { ...DEFAULT_GEMINI_APP_CONFIG }
    } catch {
      return { ...DEFAULT_GEMINI_APP_CONFIG }
    }
  }

  saveConfig(config: GeminiAppConfig): void {
    writeFileAtomicSync(this.configPath, JSON.stringify(config, null, 2) + '\n', 0o600)
  }

  private tryRead(path: string): GeminiAppPoolData | null {
    if (!existsSync(path)) return null
    try {
      return parsePoolJson(readFileSync(path, 'utf8'))
    } catch {
      return null
    }
  }
}
