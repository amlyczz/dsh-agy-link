// One place for "which proxy/HOME does this agy process get".
//
// Before this module the precedence (account proxy > global config > detected
// system) and the env assembly existed in ~18 and ~20 places respectively:
// adapter, quota, oneshot, discovery, pool-auth, cli. They drifted.
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { isGeminiKeyAccountId, GEMINI_KEY_ACCOUNT_ID } from '../../common/routing-types.ts'
import type { PluginConfig } from '../../common/types.ts'
import { ensureLoopbackNoProxy, foldProxyEnvCase, isolatedHomeEnv, proxyEnvFor } from '../agy/env.ts'
import { detectSystemProxy } from './system-proxy.ts'

export interface GeminiKeyCredentials {
  apiKey: string
  baseUrl?: string
  fingerprint?: string
}

let geminiApiKeyReader: (() => string) | null = null
let geminiKeyCredentialsReader: ((accountId?: string) => GeminiKeyCredentials | null) | null = null

/** Register the host secret-store reader for `authMode === 'gemini_api_key'`. */
export function setGeminiApiKeyReader(reader: (() => string) | null): void {
  geminiApiKeyReader = reader
}

/** Register the multi-key secret/baseUrl reader keyed by virtual account id. */
export function setGeminiKeyCredentialsReader(
  reader: ((accountId?: string) => GeminiKeyCredentials | null) | null,
): void {
  geminiKeyCredentialsReader = reader
}

/** Non-secret fingerprint used as ACP `settingsTag` so key/baseUrl/proxy edits spawn a fresh process. */
export function readGeminiKeyFingerprint(
  accountId?: string,
  fallbackBaseUrl = '',
  fallbackProxy = '',
): string | undefined {
  const creds = geminiKeyCredentialsReader?.(accountId)
  const rawId = accountId ?? ''
  // Respect explicit deletion when a specific multi-key id no longer exists.
  if (creds === null && rawId !== '' && rawId !== GEMINI_KEY_ACCOUNT_ID) return undefined
  const apiKey = (creds?.apiKey ?? geminiApiKeyReader?.() ?? '').trim()
  if (apiKey === '') return undefined
  const baseUrl = ((creds?.baseUrl ?? '').trim() || fallbackBaseUrl.trim())
  const proxy = fallbackProxy.trim()
  return createHash('sha256').update(`${apiKey}|${baseUrl}|${proxy}`).digest('hex').slice(0, 8)
}

export interface AccountEnvRef {
  id?: string
  /** Isolated HOME for a secondary account; empty/undefined = system HOME. */
  dir?: string
  proxyUrl?: string
}

/** Account proxy > global proxy > detected system proxy. */
export function pickProxy(accountProxy: string | undefined, globalProxy: string | undefined): string | undefined {
  const own = (accountProxy ?? '').trim()
  if (own !== '') return own
  const global = (globalProxy ?? '').trim()
  if (global !== '') return global
  return detectSystemProxy() ?? undefined
}

export function resolveProxy(account: AccountEnvRef | undefined, cfg: PluginConfig): string | undefined {
  return pickProxy(account?.proxyUrl, cfg.proxyUrl)
}

/** HOME agy will use: the isolated account dir, else the real user HOME. */
export function accountHome(account: AccountEnvRef | undefined): string {
  return account?.dir !== undefined && account.dir !== '' ? account.dir : (process.env.HOME ?? homedir())
}

export interface BuildAgyEnvInput {
  account?: AccountEnvRef
  cfg: PluginConfig
  base?: NodeJS.ProcessEnv
  /** Stamped into the child env so the MCP bridge can resolve the DSH session. */
  sessionId?: string
  /** Explicit override for `GEMINI_API_KEY` (defaults to registered host reader). */
  geminiApiKey?: string
  /**
   * Add the telemetry opt-out flags. Callers that already set them keep this
   * true; the provider path keeps its historical env exactly (false).
   */
  telemetryFlags?: boolean
}

export interface BuildAgyEnvWithProxyInput {
  account?: AccountEnvRef
  proxy?: string
  base?: NodeJS.ProcessEnv
  sessionId?: string
  /** Opt-in CloudCode endpoint override (issue #265); empty = agy's upstream. */
  cloudCodeUrl?: string
  /** Override for agy `AGY_CLI_AUTO_COMPACT_OVERRIDE` (`80%`, `800K`, `0.5M`, token count). */
  autoCompactOverride?: string
  /** Direct Gemini API Key (`GEMINI_API_KEY`) when `authMode === 'gemini_api_key'`. */
  geminiApiKey?: string
  /** Optional `GOOGLE_GEMINI_BASE_URL` endpoint override. */
  geminiBaseUrl?: string
}

/** Same assembly when the caller already resolved the proxy (quota/oneshot). */
export function buildAgyEnvWithProxy(input: BuildAgyEnvWithProxyInput): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...(input.base ?? process.env) }
  if (input.sessionId !== undefined && input.sessionId !== '') env.DSH_MCP_SESSION = input.sessionId
  if (input.account?.dir !== undefined && input.account.dir !== '') {
    Object.assign(env, isolatedHomeEnv(input.account.dir))
  }
  const compact = input.autoCompactOverride?.trim()
  if (compact !== undefined && compact !== '') env.AGY_CLI_AUTO_COMPACT_OVERRIDE = compact
  const apiKey = input.geminiApiKey?.trim()
  if (apiKey !== undefined && apiKey !== '') {
    env.GEMINI_API_KEY = apiKey
    delete env.GOOGLE_API_KEY
    const baseUrl = input.geminiBaseUrl?.trim()
    if (baseUrl !== undefined && baseUrl !== '') env.GOOGLE_GEMINI_BASE_URL = baseUrl
    else delete env.GOOGLE_GEMINI_BASE_URL
  }
  // Applied before the proxy vars so it composes with `proxyUrl`. `agy` reads
  // this as `Overriding CloudCodeServerURL`; it is the only wire-level seam.
  // Empty = inherit whatever the launching environment exported (the documented
  // workaround for issue #265), never delete it.
  const cloudCode = input.cloudCodeUrl?.trim()
  if (cloudCode !== undefined && cloudCode !== '') env.CLOUD_CODE_URL = cloudCode
  const proxy = input.proxy?.trim()
  if (proxy !== undefined && proxy !== '') {
    Object.assign(env, proxyEnvFor(proxy))
    // Never route our own loopback bridge / OAuth callback through the proxy.
    ensureLoopbackNoProxy(env)
  }
  // Windows blocks are case-insensitive: collapse the paired spellings so no
  // child inherits duplicate keys (breaks PowerShell's env: provider).
  foldProxyEnvCase(env)
  return env
}

export function buildAgyEnv(input: BuildAgyEnvInput): NodeJS.ProcessEnv {
  const isKeyAcc = isGeminiKeyAccountId(input.account?.id)
  const useKey = isKeyAcc || (input.account === undefined && input.cfg.authMode === 'gemini_api_key')
  const creds = useKey ? geminiKeyCredentialsReader?.(input.account?.id) : null
  const apiKey = useKey
    ? (input.geminiApiKey ?? creds?.apiKey ?? geminiApiKeyReader?.() ?? '').trim()
    : ''
  const geminiBaseUrl = (creds?.baseUrl ?? '').trim() || input.cfg.geminiBaseUrl
  const env = buildAgyEnvWithProxy({
    ...(input.account === undefined ? {} : { account: input.account }),
    proxy: resolveProxy(input.account, input.cfg),
    cloudCodeUrl: input.cfg.cloudCodeUrl,
    autoCompactOverride: input.cfg.autoCompactOverride,
    ...(apiKey !== '' ? { geminiApiKey: apiKey, geminiBaseUrl } : {}),
    ...(input.base === undefined ? {} : { base: input.base }),
    ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
  })
  if (!useKey || apiKey === '') {
    delete env.GEMINI_API_KEY
    delete env.GOOGLE_API_KEY
    delete env.GOOGLE_GEMINI_BASE_URL
  }
  if (input.telemetryFlags === true && input.cfg.disableTelemetry) {
    env.DO_NOT_TRACK = '1'
    env.DISABLE_TELEMETRY = '1'
    env.GOOGLE_CLOUD_DISABLE_TELEMETRY = '1'
    env.ANTIGRAVITY_DISABLE_TELEMETRY = '1'
  } else {
    delete env.DO_NOT_TRACK
    delete env.DISABLE_TELEMETRY
    delete env.GOOGLE_CLOUD_DISABLE_TELEMETRY
    delete env.ANTIGRAVITY_DISABLE_TELEMETRY
  }
  return env
}
