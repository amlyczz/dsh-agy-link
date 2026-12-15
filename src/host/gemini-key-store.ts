// Isolated storage and home-directory wiring for Gemini API Key mode
// (`GEMINI_API_KEY` + `modelProvider: "gemini"` + optional `GOOGLE_GEMINI_BASE_URL`).
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tryWriteFileAtomic, writeFileAtomicSync } from '../common/atomic-write.ts'
import { stateDir } from '../common/config.ts'
import {
  GEMINI_KEY_ACCOUNT_ID,
  LLM_GATEWAY_ACCOUNT_ID,
  extractGeminiKeyId,
  geminiKeyAccountId,
  isGatewayAccountId,
  isGeminiKeyAccountId,
  type ManagedAccount,
} from '../common/pool-types.ts'
import type { GatewayPoolLike } from '../common/gateway.ts'
import type { PluginConfig } from '../common/types.ts'
import type { AccountPoolManager } from './pool.ts'
import { buildGatewayAccount } from './gateway-store.ts'

export interface GeminiKeyPoolCatalogSource {
  hasEnabledKey(): boolean
  getKeyByAccountId(id: string): { id: string; alias?: string; proxyUrl?: string } | undefined
  selectKey(): { id: string; alias?: string; proxyUrl?: string } | undefined
  getPool(): { keys: ReadonlyArray<{ id: string; alias?: string; proxyUrl?: string; enabled: boolean }> }
}
import { supportsSshIsolation } from '../runtime/agy/env.ts'
import { acquireCredentialSlot } from './credential-slot.ts'
import { detectSystemProxy } from './wincred.ts'
import { probeProcess } from './runner.ts'

const SECRET_FILENAME = 'gemini-api-key.secret'
const POOL_FILENAME = 'gemini-api-keys.json'
const HOME_DIRNAME = 'gemini-key-home'
const MULTI_HOME_DIRNAME = 'gemini-key-homes'

export function geminiKeySecretPath(baseDir = stateDir()): string {
  return join(baseDir, SECRET_FILENAME)
}

export function geminiKeyHomeDir(baseDir = stateDir(), keyId?: string): string {
  if (!keyId || keyId === GEMINI_KEY_ACCOUNT_ID) return join(baseDir, HOME_DIRNAME)
  const unwrapped = extractGeminiKeyId(keyId) ?? keyId
  if (unwrapped === GEMINI_KEY_ACCOUNT_ID) return join(baseDir, HOME_DIRNAME)
  const safeId = unwrapped.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^_+$/, 'key')
  return join(baseDir, MULTI_HOME_DIRNAME, safeId)
}

export function readGeminiApiKey(baseDir?: string): string {
  const file = geminiKeySecretPath(baseDir)
  try {
    if (!existsSync(file)) return ''
    return readFileSync(file, 'utf8').trim()
  } catch {
    return ''
  }
}

export function writeGeminiApiKey(key: string, baseDir?: string): void {
  const clean = key.trim()
  if (clean === '') throw new Error('Gemini API key must not be empty')
  if (/[\r\n\0]/.test(clean)) throw new Error('Gemini API key must not contain control characters')
  const resolvedBase = baseDir ?? stateDir()
  writeFileAtomicSync(geminiKeySecretPath(resolvedBase), clean + '\n', 0o600)
  const poolFile = join(resolvedBase, POOL_FILENAME)
  if (existsSync(poolFile)) {
    try {
      const parsed = JSON.parse(readFileSync(poolFile, 'utf8')) as { version?: number; activeKeyId?: string; keys?: Array<Record<string, unknown>> }
      if (parsed && Array.isArray(parsed.keys)) {
        const idx = parsed.keys.findIndex((k) => k?.id === GEMINI_KEY_ACCOUNT_ID)
        const entry = { id: GEMINI_KEY_ACCOUNT_ID, alias: 'Gemini Key', apiKey: clean, enabled: true, createdAt: Date.now() }
        if (idx >= 0) parsed.keys[idx] = { ...parsed.keys[idx], apiKey: clean, enabled: true }
        else parsed.keys.unshift(entry)
        parsed.activeKeyId ??= GEMINI_KEY_ACCOUNT_ID
        writeFileAtomicSync(poolFile, JSON.stringify(parsed, null, 2) + '\n', 0o600)
      }
    } catch { /* best-effort mirror */ }
  }
}

export function clearGeminiApiKey(baseDir?: string): void {
  const resolvedBase = baseDir ?? stateDir()
  const file = geminiKeySecretPath(resolvedBase)
  try {
    if (existsSync(file)) rmSync(file, { force: true })
  } catch {
    // ignore missing/locked file
  }
  const poolFile = join(resolvedBase, POOL_FILENAME)
  if (existsSync(poolFile)) {
    try {
      const parsed = JSON.parse(readFileSync(poolFile, 'utf8')) as { version?: number; activeKeyId?: string; keys?: Array<Record<string, unknown>> }
      if (parsed && Array.isArray(parsed.keys)) {
        parsed.keys = parsed.keys.filter((k) => k?.id !== GEMINI_KEY_ACCOUNT_ID)
        if (parsed.activeKeyId === GEMINI_KEY_ACCOUNT_ID) {
          const next = parsed.keys.find((k) => k?.enabled !== false && typeof k?.id === 'string')?.id as string | undefined
          if (next) parsed.activeKeyId = next
          else delete parsed.activeKeyId
        }
        writeFileAtomicSync(poolFile, JSON.stringify(parsed, null, 2) + '\n', 0o600)
      }
    } catch { /* best-effort mirror */ }
  }
}

export function hasGeminiApiKey(baseDir?: string): boolean {
  if (readGeminiApiKey(baseDir) !== '') return true
  const poolFile = join(baseDir ?? stateDir(), POOL_FILENAME)
  if (!existsSync(poolFile)) return false
  try {
    const parsed = JSON.parse(readFileSync(poolFile, 'utf8')) as { keys?: Array<{ apiKey?: unknown; enabled?: unknown }> }
    return Array.isArray(parsed?.keys) && parsed.keys.some((k) => typeof k?.apiKey === 'string' && k.apiKey.trim() !== '')
  } catch {
    return false
  }
}

export function maskGeminiApiKey(key = readGeminiApiKey()): string {
  const clean = key.trim()
  if (clean === '') return ''
  if (clean.length < 10) return '****'
  return `${clean.slice(0, 4)}…${clean.slice(-4)}`
}

/**
 * Ensure `<stateDir>/gemini-key-home/.gemini/antigravity-cli/settings.json`
 * carries `"modelProvider": "gemini"` without clobbering unrelated keys.
 */
export function ensureGeminiKeyHome(baseDir?: string, keyId?: string): string {
  const home = geminiKeyHomeDir(baseDir, keyId)
  const settingsFile = join(home, '.gemini', 'antigravity-cli', 'settings.json')
  let doc: Record<string, unknown> = {}
  if (existsSync(settingsFile)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(settingsFile, 'utf8').trim())
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        doc = { ...(parsed as Record<string, unknown>) }
      } else {
        return home
      }
    } catch {
      return home
    }
  }
  if (doc.modelProvider !== 'gemini') {
    doc.modelProvider = 'gemini'
    tryWriteFileAtomic(settingsFile, JSON.stringify(doc, null, 2) + '\n')
  }
  return home
}

/** Build the ephemeral isolated ManagedAccount descriptor for Gemini API Key mode/pool. */
export function buildGeminiKeyAccount(
  proxyUrl?: string,
  baseDir?: string,
  keyMeta?: { id?: string; alias?: string; proxyUrl?: string },
): ManagedAccount {
  const rawId = keyMeta?.id?.trim()
  const keyId = (rawId ? extractGeminiKeyId(rawId) ?? rawId : '') || GEMINI_KEY_ACCOUNT_ID
  const dir = ensureGeminiKeyHome(baseDir, keyId)
  const effectiveProxy = (keyMeta?.proxyUrl ?? '').trim() || (proxyUrl ?? '').trim()
  return {
    id: geminiKeyAccountId(keyId),
    alias: keyMeta?.alias?.trim() || 'Gemini Key',
    dir,
    enabled: true,
    systemHome: false,
    quotas: {},
    cooldowns: {},
    createdAt: 0,
    ...(effectiveProxy !== '' ? { proxyUrl: effectiveProxy } : {}),
  }
}

async function probeGatewayCatalogModels(
  deps: {
    gateway?: GatewayPoolLike
    getDiscoveryEnv: (account?: ManagedAccount) => NodeJS.ProcessEnv
  },
  bin: string,
  cfg: PluginConfig,
  signal?: AbortSignal,
) {
  const gwCfg = deps.gateway ? deps.gateway.resolveConfig(cfg) : undefined
  if (gwCfg && !gwCfg.configured) throw new Error('AGY_LLM_GATEWAY_URL is not configured')
  const gwAcc = deps.gateway ? deps.gateway.buildAccount(cfg) : buildGatewayAccount(cfg)
  const out = await probeProcess(bin, ['models'], 30_000, signal, deps.getDiscoveryEnv(gwAcc), cfg.suppressAgyAutoUpdate)
  if (out.code !== 0 && out.stdout.trim() === '') {
    throw new Error('agy models failed (gateway): ' + (out.stderrTail.trim() !== '' ? out.stderrTail.trim().slice(-200) : 'exit ' + String(out.code)))
  }
  return { stdout: out.stdout, stderr: out.stderrTail, accountId: LLM_GATEWAY_ACCOUNT_ID }
}

export function createCatalogDiscoverFn(deps: {
  bin: () => string | null
  version: () => string | null
  pool: AccountPoolManager
  geminiKeys?: GeminiKeyPoolCatalogSource
  gateway?: GatewayPoolLike
  getConfig: () => PluginConfig
  getDiscoveryEnv: (account?: ManagedAccount) => NodeJS.ProcessEnv
  log: (msg: string, level?: 'info' | 'warn') => void
}) {
  return async (signal?: AbortSignal, accountId?: string) => {
    const b = deps.bin()
    if (!b) throw new Error('agy binary not found')
    const cfg = deps.getConfig()

    if (cfg.authMode === 'llm_gateway' || isGatewayAccountId(accountId)) {
      return probeGatewayCatalogModels(deps, b, cfg, signal)
    }
    if (cfg.authMode === 'gateway_fallback' && !accountId && deps.gateway?.resolveConfig(cfg).configured && !deps.pool.getAccounts().some((a) => a.enabled && !a.authRequired)) {
      return probeGatewayCatalogModels(deps, b, cfg, signal)
    }

    if (cfg.authMode === 'gemini_api_key' || isGeminiKeyAccountId(accountId)) {
      const hasKey = deps.geminiKeys ? deps.geminiKeys.hasEnabledKey() : hasGeminiApiKey()
      if (!hasKey) throw new Error('GEMINI_API_KEY is not configured')
      const resolvedKey = deps.geminiKeys
        ? ((accountId ? deps.geminiKeys.getKeyByAccountId(accountId) : undefined)
          ?? deps.geminiKeys.selectKey()
          ?? deps.geminiKeys.getPool().keys.find((k) => k.enabled))
        : undefined
      const keyMeta = resolvedKey
        ? { id: resolvedKey.id, alias: resolvedKey.alias, ...(resolvedKey.proxyUrl ? { proxyUrl: resolvedKey.proxyUrl } : {}) }
        : (accountId ? { id: accountId } : undefined)
      const keyAcc = buildGeminiKeyAccount(cfg.proxyUrl?.trim() || undefined, undefined, keyMeta)
      const out = await probeProcess(b, ['models'], 30_000, signal, deps.getDiscoveryEnv(keyAcc), cfg.suppressAgyAutoUpdate)
      if (out.code !== 0 && out.stdout.trim() === '') {
        throw new Error('agy models failed: ' + (out.stderrTail.trim() !== '' ? out.stderrTail.trim().slice(-200) : 'exit ' + String(out.code)))
      }
      return { stdout: out.stdout, stderr: out.stderrTail, accountId: keyAcc.id }
    }

    const poolData = deps.pool.getPoolData()
    let candidateAccount: ManagedAccount | undefined
    if (accountId) {
      const targetAcc = deps.pool.getAccount(accountId)
      if (!targetAcc || !targetAcc.enabled || targetAcc.authRequired) {
        throw new Error(`account ${accountId} is unavailable for model discovery`)
      }
      candidateAccount = targetAcc
    } else {
      const pickEnabled = (id?: string): ManagedAccount | undefined => {
        if (!id) return undefined
        const acc = deps.pool.getAccount(id)
        return acc && acc.enabled && !acc.authRequired ? acc : undefined
      }
      candidateAccount =
        pickEnabled(deps.pool.getActiveAccountId('google'))
        ?? pickEnabled(poolData.lastActiveAccountId)
        ?? pickEnabled(poolData.primaryAccountId)
        ?? deps.pool.getAccounts().find((a) => a.enabled && !a.authRequired)
      if (!candidateAccount && deps.pool.getAccounts().length > 0) {
        throw new Error('no enabled account available for model discovery')
      }
    }

    const probeModelsFor = async (acc: ManagedAccount | undefined) => {
      const needsWinSlot =
        process.platform === 'win32'
        && process.env.NODE_TEST_CONTEXT === undefined
        && Boolean(acc && acc.dir && !acc.systemHome)
        && !supportsSshIsolation(deps.version())
      const lease = needsWinSlot
        ? await acquireCredentialSlot(acc, deps.pool, {
            baseDir: deps.pool.dir,
            proxyUrl: acc?.proxyUrl || cfg.proxyUrl || detectSystemProxy() || undefined,
            log: deps.log,
            signal,
            dispatchTimeoutMs: 8_000,
            parallel: cfg.parallelSameAccount,
            respectExternalSignIn: cfg.respectExternalSignIn,
          })
        : undefined
      try {
        return await probeProcess(b, ['models'], 30_000, signal, deps.getDiscoveryEnv(acc), cfg.suppressAgyAutoUpdate)
      } finally {
        lease?.release()
      }
    }

    let probedAccount = candidateAccount
    let out = await probeModelsFor(candidateAccount)
    if (
      !accountId
      && (out.code !== 0 || out.stdout.includes('Please sign in') || /sign in|auth|not logged in/i.test(out.stderrTail))
      && (!candidateAccount || !candidateAccount.dir)
    ) {
      const secondary = deps.pool.getAccounts().find((a) => a.enabled && !a.authRequired && a.dir)
      if (secondary) {
        const secondaryOut = await probeModelsFor(secondary)
        if (secondaryOut.code === 0 && secondaryOut.stdout.trim() !== '') {
          out = secondaryOut
          probedAccount = secondary
        }
      }
    }
    if (out.code !== 0 && out.stdout.trim() === '') {
      throw new Error('agy models failed: ' + (out.stderrTail.trim() !== '' ? out.stderrTail.trim().slice(-200) : 'exit ' + String(out.code)))
    }
    return {
      stdout: out.stdout,
      stderr: out.stderrTail,
      ...(probedAccount ? { accountId: probedAccount.id } : {}),
    }
  }
}
