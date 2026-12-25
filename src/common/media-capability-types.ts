// Pure multimodal media & research capability types, error taxonomy,
// cost tiers, per-capability cooldown entries, and durable job shapes.
// Leaf module in src/common: zero runtime/host/domain imports.

export type MediaCapability = 'image' | 'video' | 'music' | 'tts' | 'deep_research'

export const MEDIA_CAPABILITIES: readonly MediaCapability[] = [
  'image',
  'video',
  'music',
  'tts',
  'deep_research',
] as const

export type MediaBackendId = 'agy_oauth' | 'gemini_app' | 'gemini_api_key'

export const MEDIA_BACKEND_IDS: readonly MediaBackendId[] = [
  'agy_oauth',
  'gemini_app',
  'gemini_api_key',
] as const

export type MediaCostTier = 'subscription' | 'paid_api'

export type MediaErrorCode =
  | 'BAD_PARAMS'
  | 'EMPTY_PROMPT'
  | 'NO_BACKEND'
  | 'NO_ACCOUNT'
  | 'QUOTA_EXHAUSTED'
  | 'PAID_FALLBACK_BLOCKED'
  | 'BILLING_REQUIRED'
  | 'ENDPOINT_UNSUPPORTED'
  | 'REGION_UNSUPPORTED'
  | 'AUTH_ERROR'
  | 'TOS_VIOLATION'
  | 'UI_SELECTOR_DRIFT'
  | 'TAKEOVER_REQUIRED'
  | 'TIMEOUT'
  | 'ABORTED'
  | 'ARTIFACT_NOT_FOUND'
  | 'ARTIFACT_INVALID'
  | 'EXECUTION_FAILED'

export interface CapabilityCooldownEntry {
  /** Epoch ms until which this capability bucket is skipped on this credential. */
  readonly until: number
  readonly reason?: string
  /** True when the failure reflects unsupported endpoint/billing rather than rate limit. */
  readonly unsupported?: boolean
}

export type CapabilityCooldownMap = Partial<Record<MediaCapability, CapabilityCooldownEntry>>

export type MediaJobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'

export interface MediaJobRecord {
  readonly id: string
  readonly capability: MediaCapability
  readonly status: MediaJobStatus
  readonly backend: MediaBackendId
  readonly accountId?: string
  readonly remoteOperationName?: string
  readonly remoteInteractionId?: string
  readonly prompt: string
  readonly params?: Readonly<Record<string, string | number | boolean | readonly string[]>>
  readonly artifactPath?: string
  readonly audioPath?: string
  readonly mime?: string
  readonly bytes?: number
  readonly width?: number
  readonly height?: number
  readonly durationSec?: number
  readonly reportText?: string
  readonly errorCode?: MediaErrorCode
  readonly error?: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly completedAt?: number
}

export type MediaBackendPreference = 'auto' | MediaBackendId

export interface MediaGenerationRequest {
  readonly capability: Exclude<MediaCapability, 'deep_research'>
  readonly prompt: string
  readonly name?: string
  readonly aspectRatio?: string
  readonly durationSeconds?: number
  readonly format?: 'video' | 'gif' | 'mp3' | 'wav'
  readonly genre?: string
  readonly vocals?: boolean
  readonly voice?: string
  readonly style?: string
  readonly imagePaths?: readonly string[]
  readonly audioPaths?: readonly string[]
  readonly previousInteractionId?: string
  readonly outPath?: string
  readonly model?: string
  readonly backend?: MediaBackendPreference
  readonly wait?: boolean
  readonly syncWaitMs?: number
  readonly timeoutMs?: number
  readonly maxBytes?: number
  readonly force?: boolean
}

export interface ResearchRequest {
  readonly query: string
  readonly depth?: 'standard' | 'max'
  readonly audioOverview?: boolean
  readonly outPath?: string
  readonly backend?: MediaBackendPreference
  readonly wait?: boolean
  readonly syncWaitMs?: number
  readonly timeoutMs?: number
}

export interface MediaArtifactResult {
  readonly ok: boolean
  readonly capability: MediaCapability
  readonly status: MediaJobStatus
  readonly jobId?: string
  readonly backend?: MediaBackendId
  readonly accountId?: string
  readonly model?: string
  readonly path?: string
  readonly sourcePath?: string
  readonly audioPath?: string
  readonly mime?: string
  readonly bytes?: number
  readonly width?: number
  readonly height?: number
  readonly aspectRatio?: string
  readonly interactionId?: string
  readonly reportText?: string
  readonly durationMs: number
  readonly attempts: number
  readonly code?: MediaErrorCode
  readonly error?: string
}

export function isMediaCapability(value: string): value is MediaCapability {
  return (MEDIA_CAPABILITIES as readonly string[]).includes(value)
}

export function isMediaBackendId(value: string): value is MediaBackendId {
  return (MEDIA_BACKEND_IDS as readonly string[]).includes(value)
}
