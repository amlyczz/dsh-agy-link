// One place for "which proxy/HOME does this agy process get".
//
// Before this module the precedence (account proxy > global config > detected
// system) and the env assembly existed in ~18 and ~20 places respectively:
// adapter, quota, oneshot, discovery, pool-auth, cli. They drifted.
import { homedir } from 'node:os'
import type { PluginConfig } from '../../common/types.ts'
import { ensureLoopbackNoProxy, foldProxyEnvCase, isolatedHomeEnv, proxyEnvFor } from '../agy/env.ts'
import { detectSystemProxy } from './system-proxy.ts'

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
}

/** Same assembly when the caller already resolved the proxy (quota/oneshot). */
export function buildAgyEnvWithProxy(input: BuildAgyEnvWithProxyInput): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...(input.base ?? process.env) }
  if (input.sessionId !== undefined && input.sessionId !== '') env.DSH_MCP_SESSION = input.sessionId
  if (input.account?.dir !== undefined && input.account.dir !== '') {
    Object.assign(env, isolatedHomeEnv(input.account.dir))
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
  const env = buildAgyEnvWithProxy({
    ...(input.account === undefined ? {} : { account: input.account }),
    proxy: resolveProxy(input.account, input.cfg),
    cloudCodeUrl: input.cfg.cloudCodeUrl,
    ...(input.base === undefined ? {} : { base: input.base }),
    ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
  })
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
