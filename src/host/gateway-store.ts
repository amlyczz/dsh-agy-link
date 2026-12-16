// Isolated storage, secret file (`0o600`), home directory, and runtime state
// manager for the Internal LLM Gateway (`AGY_LLM_GATEWAY_*`).
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomicSync } from '../common/atomic-write.ts'
import { stateDir } from '../common/config.ts'
import {
  normalizeGatewayUrlForCompare,
  resolveGatewayConfig,
  type GatewayConfigFields,
  type GatewayPoolLike,
  type GatewayStateSnapshot,
  type ResolvedGatewayConfig,
} from '../common/gateway.ts'
import { redactSecretsInText } from '../common/proxy-validate.ts'
import { LLM_GATEWAY_ACCOUNT_ID, type LlmGatewaySummary } from '../common/routing-types.ts'
import type { ManagedAccount } from '../common/pool-types.ts'
import {
  buildGatewayPublicView,
  defaultGatewayState,
  GATEWAY_AUTH_COOLDOWN_MS,
  GATEWAY_UNSUPPORTED_MODEL_TTL_MS,
  gatewayCooldownUntil,
} from '../domain/gateway/selection.ts'

export function maskGatewayApiKey(key: string): string {
  const clean = key.trim()
  if (clean === '') return ''
  if (clean.length < 10) return '****'
  return `${clean.slice(0, 4)}…${clean.slice(-4)}`
}

const GATEWAY_STATE_FILENAME = 'llm-gateway.json'
const GATEWAY_SECRET_FILENAME = 'gateway-api-key.secret'
const GATEWAY_HOME_DIRNAME = 'gateway-home'

export function gatewayStatePath(baseDir = stateDir()): string {
  return join(baseDir, GATEWAY_STATE_FILENAME)
}

export function gatewaySecretPath(baseDir = stateDir()): string {
  return join(baseDir, GATEWAY_SECRET_FILENAME)
}

export function gatewayHomeDir(baseDir = stateDir()): string {
  return join(baseDir, GATEWAY_HOME_DIRNAME)
}

export function ensureGatewayHome(baseDir?: string): string {
  const home = gatewayHomeDir(baseDir)
  try {
    mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true })
  } catch {
    return home
  }
  return home
}

export function readGatewayApiKey(baseDir?: string): string {
  const file = gatewaySecretPath(baseDir)
  try {
    if (!existsSync(file)) return ''
    return readFileSync(file, 'utf8').trim()
  } catch {
    return ''
  }
}

export function writeGatewayApiKey(key: string, baseDir?: string): void {
  const clean = key.trim()
  if (clean === '') throw new Error('Gateway API key must not be empty')
  if (/[\r\n\0]/.test(clean)) throw new Error('Gateway API key must not contain control characters')
  writeFileAtomicSync(gatewaySecretPath(baseDir), clean + '\n', 0o600)
}

export function clearGatewayApiKey(baseDir?: string): void {
  const file = gatewaySecretPath(baseDir)
  try {
    if (existsSync(file)) rmSync(file, { force: true })
  } catch {
    return
  }
}

function fileMtimeMs(file: string): number {
  try {
    return existsSync(file) ? statSync(file).mtimeMs : -1
  } catch {
    return -1
  }
}

function normalizeGatewayState(raw: unknown): GatewayStateSnapshot {
  const base = defaultGatewayState()
  if (!raw || typeof raw !== 'object') return base
  const r = raw as Record<string, unknown>
  const alias = typeof r.alias === 'string' && r.alias.trim() !== '' ? r.alias.trim() : base.alias
  const apiKeyUrl = typeof r.apiKeyUrl === 'string' ? normalizeGatewayUrlForCompare(r.apiKeyUrl) : ''
  const now = Date.now()
  let unsupportedModelUntil: Record<string, number> | undefined
  if (r.unsupportedModelUntil && typeof r.unsupportedModelUntil === 'object' && !Array.isArray(r.unsupportedModelUntil)) {
    const entries: Record<string, number> = {}
    for (const [k, v] of Object.entries(r.unsupportedModelUntil as Record<string, unknown>)) {
      if (k.trim() !== '' && typeof v === 'number' && Number.isFinite(v) && v > now) entries[k.trim()] = v
    }
    if (Object.keys(entries).length > 0) unsupportedModelUntil = entries
  }
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : true,
    alias,
    ...(apiKeyUrl !== '' ? { apiKeyUrl } : {}),
    ...(typeof r.lastUsedAt === 'number' && Number.isFinite(r.lastUsedAt) ? { lastUsedAt: r.lastUsedAt } : {}),
    ...(typeof r.cooldownUntil === 'number' && Number.isFinite(r.cooldownUntil) ? { cooldownUntil: r.cooldownUntil } : {}),
    ...(typeof r.cooldownReason === 'string' ? { cooldownReason: r.cooldownReason } : {}),
    ...(typeof r.consecutiveFailures === 'number' && Number.isFinite(r.consecutiveFailures) ? { consecutiveFailures: r.consecutiveFailures } : {}),
    ...(r.authInvalid === true ? { authInvalid: true } : {}),
    ...(typeof r.authInvalidUntil === 'number' && Number.isFinite(r.authInvalidUntil) ? { authInvalidUntil: r.authInvalidUntil } : {}),
    ...(typeof r.authError === 'string' ? { authError: r.authError } : {}),
    ...(unsupportedModelUntil ? { unsupportedModelUntil } : {}),
  }
}

export function readGatewayStateSnapshot(baseDir = stateDir()): GatewayStateSnapshot {
  const file = gatewayStatePath(baseDir)
  try {
    if (!existsSync(file)) return defaultGatewayState()
    return normalizeGatewayState(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    return defaultGatewayState()
  }
}

export function buildGatewayAccount(
  cfg: Partial<GatewayConfigFields> & { proxyUrl?: string },
  state?: GatewayStateSnapshot,
  baseDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): ManagedAccount {
  const st = state ?? readGatewayStateSnapshot(baseDir)
  const resolved = resolveGatewayConfig(cfg, readGatewayApiKey(baseDir), env, st.apiKeyUrl ?? '')
  const dir = ensureGatewayHome(baseDir)
  const proxy = resolved.proxyUrl.trim()
  return {
    id: LLM_GATEWAY_ACCOUNT_ID,
    alias: st.alias || 'LLM Gateway',
    dir,
    enabled: st.enabled,
    systemHome: false,
    quotas: {},
    cooldowns: {},
    createdAt: 0,
    ...(proxy !== '' ? { proxyUrl: proxy } : {}),
  }
}

export class LlmGatewayManager implements GatewayPoolLike {
  private readonly dirOverride: string | undefined
  private state: GatewayStateSnapshot
  private lastMtime = -1
  onChange?: () => void
  onConfigChanged?: () => void

  constructor(baseDir?: string) {
    this.dirOverride = baseDir
    this.state = this.reloadFromDisk()
  }

  private resolveBaseDir(): string {
    return this.dirOverride ?? stateDir()
  }

  private reloadFromDisk(): GatewayStateSnapshot {
    const file = gatewayStatePath(this.resolveBaseDir())
    this.lastMtime = fileMtimeMs(file)
    this.state = readGatewayStateSnapshot(this.resolveBaseDir())
    return this.state
  }

  private ensureFresh(): GatewayStateSnapshot {
    const mtime = fileMtimeMs(gatewayStatePath(this.resolveBaseDir()))
    if (mtime !== this.lastMtime) return this.reloadFromDisk()
    return this.state
  }

  private persist(): void {
    const file = gatewayStatePath(this.resolveBaseDir())
    writeFileAtomicSync(file, JSON.stringify(this.state, null, 2) + '\n', 0o600)
    this.lastMtime = fileMtimeMs(file)
    this.onChange?.()
  }

  getState(): GatewayStateSnapshot {
    const s = this.ensureFresh()
    return {
      ...s,
      ...(s.unsupportedModelUntil ? { unsupportedModelUntil: { ...s.unsupportedModelUntil } } : {}),
    }
  }

  resolveConfig(cfg: Partial<GatewayConfigFields>, env: NodeJS.ProcessEnv = process.env): ResolvedGatewayConfig {
    const st = this.ensureFresh()
    return resolveGatewayConfig(cfg, readGatewayApiKey(this.resolveBaseDir()), env, st.apiKeyUrl ?? '')
  }

  getPublicView(cfg: Partial<GatewayConfigFields>, now = Date.now(), env: NodeJS.ProcessEnv = process.env): LlmGatewaySummary {
    return buildGatewayPublicView(this.ensureFresh(), this.resolveConfig(cfg, env), maskGatewayApiKey, now)
  }

  buildAccount(cfg: Partial<GatewayConfigFields> & { proxyUrl?: string }, env: NodeJS.ProcessEnv = process.env): ManagedAccount {
    return buildGatewayAccount(cfg, this.ensureFresh(), this.resolveBaseDir(), env)
  }

  setEnabled(enabled: boolean): void {
    this.ensureFresh()
    if (this.state.enabled === enabled) return
    this.state.enabled = enabled
    this.persist()
    if (!enabled) this.onConfigChanged?.()
  }

  setAlias(alias: string): void {
    const clean = alias.trim()
    if (clean === '') return
    if (/[\r\n\0]/.test(clean)) throw new Error('Gateway alias must not contain control characters')
    this.ensureFresh()
    if (this.state.alias === clean) return
    this.state.alias = clean
    this.persist()
  }

  setApiKey(apiKey: string, boundUrl?: string): void {
    writeGatewayApiKey(apiKey, this.resolveBaseDir())
    this.ensureFresh()
    const norm = normalizeGatewayUrlForCompare(boundUrl)
    if (norm !== '') this.state.apiKeyUrl = norm
    else delete this.state.apiKeyUrl
    delete this.state.authInvalid
    delete this.state.authInvalidUntil
    delete this.state.authError
    delete this.state.cooldownUntil
    delete this.state.cooldownReason
    delete this.state.consecutiveFailures
    delete this.state.unsupportedModelUntil
    this.persist()
    this.onConfigChanged?.()
  }

  clearApiKey(): void {
    clearGatewayApiKey(this.resolveBaseDir())
    this.ensureFresh()
    delete this.state.apiKeyUrl
    delete this.state.authInvalid
    delete this.state.authInvalidUntil
    delete this.state.authError
    delete this.state.unsupportedModelUntil
    this.persist()
    this.onConfigChanged?.()
  }

  /** Reset transient state (and drop a stale endpoint-bound key) when gateway endpoint/config changes. */
  onEndpointConfigChanged(nextEffectiveUrl?: string): void {
    this.ensureFresh()
    const nextNorm = normalizeGatewayUrlForCompare(nextEffectiveUrl)
    if (this.state.apiKeyUrl && this.state.apiKeyUrl !== nextNorm) {
      clearGatewayApiKey(this.resolveBaseDir())
      delete this.state.apiKeyUrl
    }
    delete this.state.authInvalid
    delete this.state.authInvalidUntil
    delete this.state.authError
    delete this.state.cooldownUntil
    delete this.state.cooldownReason
    delete this.state.consecutiveFailures
    delete this.state.unsupportedModelUntil
    this.persist()
    this.onConfigChanged?.()
  }

  recordSuccess(): void {
    this.ensureFresh()
    this.state.lastUsedAt = Date.now()
    delete this.state.cooldownUntil
    delete this.state.cooldownReason
    delete this.state.consecutiveFailures
    delete this.state.authInvalid
    delete this.state.authInvalidUntil
    delete this.state.authError
    this.persist()
  }

  recordFailure(reason: string, serverResetTime?: string): void {
    this.ensureFresh()
    const now = Date.now()
    const failures = (this.state.consecutiveFailures ?? 0) + 1
    this.state.consecutiveFailures = failures
    this.state.cooldownUntil = gatewayCooldownUntil(failures, serverResetTime, now)
    this.state.cooldownReason = redactSecretsInText(reason).slice(0, 240)
    this.persist()
  }

  recordModelUnsupported(model: string): void {
    const clean = model.trim()
    if (clean === '') return
    this.ensureFresh()
    const now = Date.now()
    const next: Record<string, number> = {}
    for (const [k, until] of Object.entries(this.state.unsupportedModelUntil ?? {})) {
      if (until > now) next[k] = until
    }
    next[clean] = now + GATEWAY_UNSUPPORTED_MODEL_TTL_MS
    const entries = Object.entries(next).sort((a, b) => b[1] - a[1]).slice(0, 64)
    this.state.unsupportedModelUntil = Object.fromEntries(entries)
    this.persist()
  }

  markAuthInvalid(reason: string): void {
    this.ensureFresh()
    this.state.authInvalid = true
    this.state.authInvalidUntil = Date.now() + GATEWAY_AUTH_COOLDOWN_MS
    this.state.authError = redactSecretsInText(reason).slice(0, 240)
    this.persist()
  }

  clearCooldown(): void {
    this.ensureFresh()
    const hadState =
      this.state.cooldownUntil !== undefined
      || this.state.cooldownReason !== undefined
      || this.state.consecutiveFailures !== undefined
      || this.state.authInvalid === true
      || this.state.authInvalidUntil !== undefined
      || this.state.authError !== undefined
      || (this.state.unsupportedModelUntil !== undefined && Object.keys(this.state.unsupportedModelUntil).length > 0)
    if (!hadState) return
    delete this.state.cooldownUntil
    delete this.state.cooldownReason
    delete this.state.consecutiveFailures
    delete this.state.authInvalid
    delete this.state.authInvalidUntil
    delete this.state.authError
    delete this.state.unsupportedModelUntil
    this.persist()
  }
}
