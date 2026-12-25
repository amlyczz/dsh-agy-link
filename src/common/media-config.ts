// Media & research capability configuration defaults and parser.
// Kept in its own module so `resolveConfig` and `defaultConfig` remain within
// their strict line budgets.

import { isMediaBackendId, type MediaBackendId } from './media-capability-types.ts'

export interface MediaConfigFields {
  /** Experimental opt-in (default `false`): register `agy_media` when a Cost-Gate-authorized backend can serve video/music/tts. */
  mediaTool: boolean
  /** Experimental opt-in (default `false`): register `agy_research` when a Cost-Gate-authorized backend can serve Deep Research. */
  researchTool: boolean
  /**
   * Explicit Cost Gate: allow free subscription pools (`agy_oauth`, `gemini_app`)
   * to overflow onto paid `gemini_api_key` media endpoints (Veo, Lyria, Deep Research, Image).
   * Default `false` to prevent silent billing shock.
   */
  paidMediaFallback: boolean
  /** Preferred backend order for media & research capabilities. */
  mediaBackendOrder: readonly MediaBackendId[]
  /** Hard timeout (ms) for a long-running media/research job (default 15 min). */
  mediaJobTimeoutMs: number
  /** How long (ms) async media/research tools wait before returning a `jobId` handle (default 25s). */
  mediaSyncWaitMs: number
  /** Optional output directory override for generated media/research files; empty uses `mediaDir/generated`. */
  mediaOutputDir: string
  /** Gemini Developer API (`v1beta`) model for direct image generation. */
  geminiApiImageModel: string
  /** Gemini Developer API (`v1beta`) Veo model for `:predictLongRunning` video generation. */
  geminiApiVideoModel: string
  /** Gemini Developer API (`v1beta`) Lyria model for Interactions music generation. */
  geminiApiMusicModel: string
  /** Gemini Developer API (`v1beta`) Interactions Deep Research agent id. */
  geminiApiResearchAgent: string
  /** Gemini Developer API (`v1beta`) model for TTS speech synthesis. */
  geminiApiTtsModel: string
}

export const DEFAULT_MEDIA_BACKEND_ORDER: readonly MediaBackendId[] = [
  'agy_oauth',
  'gemini_app',
  'gemini_api_key',
] as const

export const DEFAULT_MEDIA_CONFIG: MediaConfigFields = {
  mediaTool: false,
  researchTool: false,
  paidMediaFallback: false,
  mediaBackendOrder: DEFAULT_MEDIA_BACKEND_ORDER,
  mediaJobTimeoutMs: 15 * 60_000,
  mediaSyncWaitMs: 25_000,
  mediaOutputDir: '',
  geminiApiImageModel: 'gemini-3.1-flash-image-preview',
  geminiApiVideoModel: 'veo-3.0-generate-001',
  geminiApiMusicModel: 'lyria-4',
  geminiApiResearchAgent: 'deep-research-pro-preview-12-2025',
  geminiApiTtsModel: 'gemini-2.5-flash-preview-tts',
}

function parseBool(v: unknown): boolean | undefined {
  if (typeof v === 'boolean') return v
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase()
    if (s === '1' || s === 'true' || s === 'yes' || s === 'on') return true
    if (s === '0' || s === 'false' || s === 'no' || s === 'off') return false
  }
  return undefined
}

function parsePositiveInt(v: unknown, min: number, max: number): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  if (!Number.isFinite(n)) return undefined
  return Math.min(max, Math.max(min, Math.floor(n)))
}

export function parseMediaBackendOrder(v: unknown): readonly MediaBackendId[] | undefined {
  const raw = Array.isArray(v)
    ? v
    : typeof v === 'string'
      ? v.split(/[\s,]+/).filter(Boolean)
      : null
  if (!raw) return undefined
  const out: MediaBackendId[] = []
  for (const item of raw) {
    const clean = typeof item === 'string' ? item.trim().toLowerCase() : ''
    if (isMediaBackendId(clean) && !out.includes(clean)) out.push(clean)
  }
  return out.length > 0 ? out : undefined
}

function applyRawMediaField(cfg: MediaConfigFields, src: Record<string, unknown>): void {
  const mt = parseBool(src.mediaTool)
  if (mt !== undefined) cfg.mediaTool = mt
  const rt = parseBool(src.researchTool)
  if (rt !== undefined) cfg.researchTool = rt
  const pmf = parseBool(src.paidMediaFallback)
  if (pmf !== undefined) cfg.paidMediaFallback = pmf
  const order = parseMediaBackendOrder(src.mediaBackendOrder)
  if (order) cfg.mediaBackendOrder = order
  const jto = parsePositiveInt(src.mediaJobTimeoutMs, 10_000, 60 * 60_000)
  if (jto !== undefined) cfg.mediaJobTimeoutMs = jto
  const sw = parsePositiveInt(src.mediaSyncWaitMs, 0, 10 * 60_000)
  if (sw !== undefined) cfg.mediaSyncWaitMs = sw
  if (typeof src.mediaOutputDir === 'string') cfg.mediaOutputDir = src.mediaOutputDir.trim()
  if (typeof src.geminiApiImageModel === 'string' && src.geminiApiImageModel.trim() !== '') {
    cfg.geminiApiImageModel = src.geminiApiImageModel.trim()
  }
  if (typeof src.geminiApiVideoModel === 'string' && src.geminiApiVideoModel.trim() !== '') {
    cfg.geminiApiVideoModel = src.geminiApiVideoModel.trim()
  }
  if (typeof src.geminiApiMusicModel === 'string' && src.geminiApiMusicModel.trim() !== '') {
    cfg.geminiApiMusicModel = src.geminiApiMusicModel.trim()
  }
  if (typeof src.geminiApiResearchAgent === 'string' && src.geminiApiResearchAgent.trim() !== '') {
    cfg.geminiApiResearchAgent = src.geminiApiResearchAgent.trim()
  }
  if (typeof src.geminiApiTtsModel === 'string' && src.geminiApiTtsModel.trim() !== '') {
    cfg.geminiApiTtsModel = src.geminiApiTtsModel.trim()
  }
}

export function applyMediaConfigOverrides(
  cfg: MediaConfigFields,
  entry: Record<string, unknown>,
  overrides: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): void {
  applyRawMediaField(cfg, entry)
  applyRawMediaField(cfg, overrides)
  const mt = parseBool(env.DSH_AGY_MEDIA_TOOL)
  if (mt !== undefined) cfg.mediaTool = mt
  const rt = parseBool(env.DSH_AGY_RESEARCH_TOOL)
  if (rt !== undefined) cfg.researchTool = rt
  const pmf = parseBool(env.DSH_AGY_PAID_MEDIA_FALLBACK)
  if (pmf !== undefined) cfg.paidMediaFallback = pmf
  const order = parseMediaBackendOrder(env.DSH_AGY_MEDIA_BACKEND_ORDER)
  if (order) cfg.mediaBackendOrder = order
  const jto = parsePositiveInt(env.DSH_AGY_MEDIA_JOB_TIMEOUT_MS, 10_000, 60 * 60_000)
  if (jto !== undefined) cfg.mediaJobTimeoutMs = jto
  const sw = parsePositiveInt(env.DSH_AGY_MEDIA_SYNC_WAIT_MS, 0, 10 * 60_000)
  if (sw !== undefined) cfg.mediaSyncWaitMs = sw
  if (env.DSH_AGY_MEDIA_OUTPUT_DIR) cfg.mediaOutputDir = env.DSH_AGY_MEDIA_OUTPUT_DIR.trim()
  if (env.DSH_AGY_GEMINI_API_IMAGE_MODEL) cfg.geminiApiImageModel = env.DSH_AGY_GEMINI_API_IMAGE_MODEL.trim()
  if (env.DSH_AGY_GEMINI_API_VIDEO_MODEL) cfg.geminiApiVideoModel = env.DSH_AGY_GEMINI_API_VIDEO_MODEL.trim()
  if (env.DSH_AGY_GEMINI_API_MUSIC_MODEL) cfg.geminiApiMusicModel = env.DSH_AGY_GEMINI_API_MUSIC_MODEL.trim()
  if (env.DSH_AGY_GEMINI_API_RESEARCH_AGENT) cfg.geminiApiResearchAgent = env.DSH_AGY_GEMINI_API_RESEARCH_AGENT.trim()
  if (env.DSH_AGY_GEMINI_API_TTS_MODEL) cfg.geminiApiTtsModel = env.DSH_AGY_GEMINI_API_TTS_MODEL.trim()
}
