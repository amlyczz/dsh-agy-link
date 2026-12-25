// Pure types, capability descriptors, error codes, and config contracts for
// the Gemini App (Task & Chat Mode) peer channel. Leaf module: no host/runtime imports.

import type { CapabilityCooldownMap } from './media-capability-types.ts'

export const GEMINI_APP_PROVIDER_ID = 'gemini-app' as const

export type GeminiAppMode = 'task' | 'chat'

export type GeminiAppChatTool =
  | 'none'
  | 'image'
  | 'video'
  | 'music'
  | 'deep_research'
  | 'canvas'
  | 'guided_learning'

export type GeminiAppPlatform = 'darwin' | 'win32' | 'linux' | 'remote'

export type GeminiAppDriverKind =
  | 'local-macos'
  | 'local-windows'
  | 'remote-worker'

export type GeminiAppMultiAccountMode =
  | 'ui-switch'
  | 'multi-profile'
  | 'remote-worker'
  | 'single'

export interface GeminiAppUsageLimits {
  readonly tier?: string
  readonly currentPercent?: number
  readonly currentResetText?: string
  readonly weeklyPercent?: number
  readonly weeklyResetText?: string
  /** Unlocked model ids detected from the account's live mode picker (e.g. `['gemini-helium', 'gemini-4-neon']`). */
  readonly availableModels?: readonly string[]
  readonly updatedAt: number
}

export interface DriverCapabilities {
  readonly platform: GeminiAppPlatform
  readonly driverKind: GeminiAppDriverKind
  readonly taskMode: boolean
  readonly connectedFolders: boolean
  readonly backgroundDelivery: boolean
  readonly multiAccountMode: GeminiAppMultiAccountMode
  readonly maxConcurrentTasks: number
  readonly supportsDynamicProxy: boolean
  readonly appVersion?: string
  readonly appRunning?: boolean
  /** Whether the local profile has a verified signed-in session (even when the window is closed). */
  readonly signedIn?: boolean
  /** Windows desktop placement: 'background' (isolated Win32 HDESK) or 'default' (visible desktop). */
  readonly desktop?: 'background' | 'default'
  readonly accessibilityGranted?: boolean
  readonly detectedAccountHint?: string
  readonly activeModel?: string
  /** Unlocked model ids detected from the account's live mode picker. */
  readonly availableModels?: readonly string[]
  readonly connectedFolder?: string
  readonly usageLimits?: GeminiAppUsageLimits
  readonly diagnosticError?: string
}

export type GeminiAppErrorCode =
  | 'RATE_LIMITED'
  | 'QUOTA_EXHAUSTED'
  | 'AUTH_REQUIRED'
  | 'TAKEOVER_REQUIRED'
  | 'DRIVER_UNAVAILABLE'
  | 'PERMISSION_DENIED'
  | 'UI_SELECTOR_DRIFT'
  | 'PROXY_GATEWAY_ERROR'
  | 'DISPATCH_TIMEOUT'
  | 'SLOT_TIMEOUT'
  | 'ABORTED'
  | 'EXECUTION_FAILED'

export type GeminiAppFaultScope = 'account' | 'environment' | 'takeover' | 'transient'

export interface GeminiAppFault {
  readonly code: GeminiAppErrorCode
  readonly scope: GeminiAppFaultScope
  readonly message: string
  readonly retryable: boolean
  readonly rotateAccount: boolean
  readonly retryAfterMs?: number
}

export interface GeminiAppAccount {
  id: string
  alias: string
  email?: string
  enabled: boolean
  driverKind: GeminiAppDriverKind
  /** Optional dedicated proxy URL (HTTP/HTTPS/SOCKS5) for this account. */
  proxyUrl?: string
  /** Required when driverKind === 'remote-worker'. */
  workerEndpoint?: string
  /** Optional isolated profile directory (used by Windows Electron multi-profile). */
  profileDir?: string
  /** Epoch ms until which this account is cooled down. */
  cooldownUntil?: number
  cooldownReason?: string
  /** Per-capability cooldown/unsupported map so media/research 429s never cool Task chat. */
  capabilityCooldowns?: CapabilityCooldownMap
  /** Sticky auth-required flag; requires user re-login before re-enabling. */
  authRequired?: boolean
  authRequiredReason?: string
  /** Passive telemetry counters (no official /usage API exists for Gemini App). */
  totalTasks: number
  successfulTasks: number
  failedTasks: number
  lastUsedAt?: number
  lastFailureAt?: number
  /** Last-known usage snapshot persisted across restarts for instant frame-0 quota rendering. */
  cachedUsageLimits?: GeminiAppUsageLimits
  /** Last-known unlocked model ids persisted across restarts for accurate model scoping. */
  availableModels?: string[]
  createdAt: number
}

export type GeminiAppPoolPolicy = 'manual_order' | 'least_recently_used'

export interface GeminiAppPoolData {
  version: 1
  policy: GeminiAppPoolPolicy
  activeAccountId?: string
  /** Timestamp of the last explicit "设为当前" pin on a Gemini App card. */
  manualPinAt?: number
  accounts: GeminiAppAccount[]
}

/** Canonical unified-order token prefix for Gemini App pool entries (`gemini_app:<id>`). */
export const GEMINI_APP_ACCOUNT_PREFIX = 'gemini_app:'

export function geminiAppAccountId(appId: string): string {
  const clean = appId.trim()
  if (clean === '') return ''
  if (clean.startsWith(GEMINI_APP_ACCOUNT_PREFIX)) return clean
  return `${GEMINI_APP_ACCOUNT_PREFIX}${clean}`
}

export function extractGeminiAppId(token?: string): string | undefined {
  if (typeof token !== 'string') return undefined
  if (!token.startsWith(GEMINI_APP_ACCOUNT_PREFIX)) return undefined
  const rest = token.slice(GEMINI_APP_ACCOUNT_PREFIX.length).trim()
  return rest === '' ? undefined : rest
}

export function isGeminiAppAccountId(token?: string): boolean {
  return extractGeminiAppId(token) !== undefined
}

export type HandoffJobPhase =
  | 'queued'
  | 'dispatching'
  | 'running'
  | 'awaiting_takeover'
  | 'completed'
  | 'failed'
  | 'cancelled'

export interface HandoffProgressEvent {
  readonly ts: number
  readonly phase: HandoffJobPhase
  readonly message?: string
  readonly deltaText?: string
  readonly reasoningText?: string
  readonly thinkingSteps?: readonly string[]
  readonly threadTitle?: string
  readonly takeoverReason?: string
  readonly errorCode?: GeminiAppErrorCode
}

export interface HandoffJobSpec {
  readonly jobId: string
  readonly workdir: string
  readonly handoffDir: string
  readonly promptFile: string
  readonly progressFile: string
  readonly resultFile: string
  readonly createdAt: number
}

export interface GeminiAppConfig {
  readonly enabled: boolean
  /**
   * The Gemini App channel currently owns the Gemini (google) family route.
   * Mutually exclusive with the Antigravity OAuth pool's google active pointer:
   * selecting an OAuth account clears this flag, selecting a Gemini App
   * account sets it.
   */
  readonly active: boolean
  readonly poolPolicy: GeminiAppPoolPolicy
  readonly dispatchTimeoutMs: number
  readonly slotWaitTimeoutMs: number
  readonly defaultCooldownMs: number
  readonly maxConcurrentPerAccount: number
  readonly taskIdleTimeoutMs?: number
  readonly dynamicProxyPort?: number
}

export const DEFAULT_GEMINI_APP_CONFIG: GeminiAppConfig = {
  enabled: false,
  active: false,
  poolPolicy: 'manual_order',
  dispatchTimeoutMs: 30_000,
  slotWaitTimeoutMs: 60_000,
  defaultCooldownMs: 15 * 60_000,
  maxConcurrentPerAccount: 15,
  taskIdleTimeoutMs: 300_000,
}
