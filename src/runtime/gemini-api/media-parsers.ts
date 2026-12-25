// Pure response parsers, PCM16->WAV encoder, and HTTP error classifier for
// Gemini Developer API (`v1beta`) media & Interactions endpoints.

import type { MediaErrorCode } from '../../common/media-capability-types.ts'
import { parseResetDurationMs } from '../../common/types.ts'
import { detectUpstreamRefusal } from '../../common/upstream-refusal.ts'

export interface ClassifiedApiError {
  readonly code: MediaErrorCode
  readonly message: string
  readonly retryAfterMs?: number
}

export interface ExtractedInlineMedia {
  readonly data: Buffer
  readonly mime: string
}

export interface ParsedVeoOperation {
  readonly name: string
  readonly done: boolean
  readonly errorMessage?: string
  readonly errorCode?: number
  readonly videoUri?: string
  readonly videoBytes?: Buffer
  readonly videoMime?: string
}

export interface ParsedInteraction {
  readonly id: string
  readonly status: 'in_progress' | 'completed' | 'failed' | 'cancelled'
  readonly text?: string
  readonly media?: ExtractedInlineMedia
  readonly mediaUri?: string
  readonly mediaMime?: string
  readonly errorMessage?: string
}

/**
 * Wrap raw signed 16-bit little-endian PCM bytes (`audio/L16;codec=pcm;rate=24000`,
 * returned by Gemini TTS) into a valid 44-byte RIFF/WAVE container.
 */
export function pcm16ToWav(pcm: Buffer, sampleRate = 24_000, channels = 1, bitsPerSample = 16): Buffer {
  const byteRate = sampleRate * channels * (bitsPerSample / 8)
  const blockAlign = channels * (bitsPerSample / 8)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(byteRate, 28)
  header.writeUInt16LE(blockAlign, 32)
  header.writeUInt16LE(bitsPerSample, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

function parsePcmSampleRate(mime: string): number {
  const m = mime.match(/rate\s*=\s*(\d+)/i)
  const rate = m?.[1] ? Number.parseInt(m[1], 10) : 24_000
  return Number.isFinite(rate) && rate >= 8_000 && rate <= 192_000 ? rate : 24_000
}

function extractApiErrorMessage(bodyText: string): string {
  const trimmed = bodyText.trim()
  if (!trimmed) return ''
  try {
    const parsed = JSON.parse(trimmed) as { error?: { message?: unknown; status?: unknown } }
    const msg = typeof parsed?.error?.message === 'string' ? parsed.error.message : ''
    const status = typeof parsed?.error?.status === 'string' ? parsed.error.status : ''
    if (msg && status) return `${status}: ${msg}`
    if (msg) return msg
  } catch (err) {
    void err
  }
  return trimmed.slice(0, 400)
}

function parseRetryAfterMs(retryAfterHeader: string | null | undefined, bodyText: string): number | undefined {
  if (retryAfterHeader) {
    const sec = Number(retryAfterHeader.trim())
    if (Number.isFinite(sec) && sec > 0) return Math.round(sec * 1000)
    const dt = Date.parse(retryAfterHeader)
    if (!Number.isNaN(dt) && dt > Date.now()) return dt - Date.now()
  }
  const delayMatch = bodyText.match(/"retryDelay"\s*:\s*"([^"]+)"/i)
  if (delayMatch?.[1]) {
    const ms = parseResetDurationMs(delayMatch[1])
    if (ms && ms > 0) return ms
  }
  const dur = parseResetDurationMs(bodyText)
  return dur && dur > 0 ? dur : undefined
}

/**
 * Classify Gemini Developer API (`v1beta`) HTTP failures into precise media error codes
 * so custom relay 404/501s and free-tier billing rejections never cool healthy chat keys.
 */
export function classifyGeminiApiHttpError(
  status: number,
  bodyText: string,
  retryAfterHeader?: string | null,
): ClassifiedApiError {
  const detail = extractApiErrorMessage(bodyText) || `HTTP ${status}`
  if (detectUpstreamRefusal(detail) === 'tos_violation') {
    return { code: 'TOS_VIOLATION', message: detail }
  }
  if (status === 404 || status === 501) {
    return { code: 'ENDPOINT_UNSUPPORTED', message: detail }
  }
  if (status === 429) {
    const retryAfterMs = parseRetryAfterMs(retryAfterHeader, bodyText)
    return {
      code: 'QUOTA_EXHAUSTED',
      message: detail,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    }
  }
  if (/billing|paid[- ]tier|not available on (?:the )?free|enable billing|requires? (?:a )?paid/i.test(detail)) {
    return { code: 'BILLING_REQUIRED', message: detail }
  }
  if (/location is not supported|not available in your (?:country|region)|region.*not supported/i.test(detail)) {
    return { code: 'REGION_UNSUPPORTED', message: detail }
  }
  if (status === 401 || status === 403) {
    return { code: 'AUTH_ERROR', message: detail }
  }
  if (status === 400) {
    return { code: 'BAD_PARAMS', message: detail }
  }
  return { code: 'EXECUTION_FAILED', message: detail }
}

/** Extract inline image or audio bytes from a `generateContent` JSON payload. */
export function extractGenerateContentInlineMedia(
  payload: unknown,
  wantPrefix: 'image/' | 'audio/',
): ExtractedInlineMedia | null {
  if (!payload || typeof payload !== 'object') return null
  const candidates = (payload as { candidates?: unknown[] }).candidates
  if (!Array.isArray(candidates)) return null
  for (const cand of candidates) {
    const parts = (cand as { content?: { parts?: unknown[] } })?.content?.parts
    if (!Array.isArray(parts)) continue
    for (const part of parts) {
      if (!part || typeof part !== 'object') continue
      const p = part as { inlineData?: { mimeType?: unknown; data?: unknown }; inline_data?: { mime_type?: unknown; data?: unknown } }
      const rawMime = typeof p.inlineData?.mimeType === 'string'
        ? p.inlineData.mimeType
        : typeof p.inline_data?.mime_type === 'string'
          ? p.inline_data.mime_type
          : ''
      const rawData = typeof p.inlineData?.data === 'string'
        ? p.inlineData.data
        : typeof p.inline_data?.data === 'string'
          ? p.inline_data.data
          : ''
      if (!rawMime || !rawData) continue
      const lowerMime = rawMime.toLowerCase()
      if (!lowerMime.startsWith(wantPrefix)) continue
      const decoded = Buffer.from(rawData, 'base64')
      if (decoded.length === 0) continue
      if (wantPrefix === 'audio/' && (lowerMime.startsWith('audio/l16') || lowerMime.startsWith('audio/pcm'))) {
        return { data: pcm16ToWav(decoded, parsePcmSampleRate(rawMime)), mime: 'audio/wav' }
      }
      return { data: decoded, mime: lowerMime.split(';')[0]!.trim() }
    }
  }
  return null
}

/** Parse a Veo `:predictLongRunning` / operation polling response. */
export function parseVeoOperation(payload: unknown): ParsedVeoOperation | null {
  if (!payload || typeof payload !== 'object') return null
  const obj = payload as Record<string, unknown>
  const name = typeof obj.name === 'string' ? obj.name : ''
  const done = obj.done === true
  const errObj = obj.error as { message?: unknown; code?: unknown } | undefined
  if (errObj && typeof errObj === 'object') {
    return {
      name,
      done: true,
      errorMessage: typeof errObj.message === 'string' ? errObj.message : 'Veo operation failed',
      ...(typeof errObj.code === 'number' ? { errorCode: errObj.code } : {}),
    }
  }
  const resp = obj.response as Record<string, unknown> | undefined
  const genResp = resp?.generateVideoResponse as { generatedSamples?: unknown[] } | undefined
  const samples = Array.isArray(genResp?.generatedSamples)
    ? genResp.generatedSamples
    : Array.isArray(resp?.videos)
      ? resp.videos
      : []
  for (const item of samples) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const video = (rec.video && typeof rec.video === 'object' ? rec.video : rec) as Record<string, unknown>
    const uri = typeof video.uri === 'string' ? video.uri.trim() : ''
    const b64 = typeof video.bytesBase64Encoded === 'string' ? video.bytesBase64Encoded.trim() : ''
    const mime = typeof video.mimeType === 'string' ? video.mimeType.trim() : 'video/mp4'
    if (uri) return { name, done: true, videoUri: uri, videoMime: mime }
    if (b64) return { name, done: true, videoBytes: Buffer.from(b64, 'base64'), videoMime: mime }
  }
  return { name, done }
}

function normalizeInteractionStatus(raw: unknown): ParsedInteraction['status'] {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (s === 'completed' || s === 'succeeded' || s === 'done') return 'completed'
  if (s === 'failed' || s === 'error') return 'failed'
  if (s === 'cancelled' || s === 'canceled') return 'cancelled'
  return 'in_progress'
}

/** Parse a Gemini `v1beta/interactions` response (Lyria music or Deep Research). */
export function parseInteractionResponse(payload: unknown): ParsedInteraction | null {
  if (!payload || typeof payload !== 'object') return null
  const obj = payload as Record<string, unknown>
  const id = typeof obj.id === 'string' ? obj.id : typeof obj.name === 'string' ? obj.name : ''
  const status = normalizeInteractionStatus(obj.status)
  const errObj = obj.error as { message?: unknown } | string | undefined
  const errorMessage = typeof errObj === 'string'
    ? errObj
    : typeof errObj?.message === 'string'
      ? errObj.message
      : undefined
  const texts: string[] = []
  let media: ExtractedInlineMedia | undefined
  let mediaUri: string | undefined
  let mediaMime: string | undefined

  const outputs = Array.isArray(obj.outputs) ? obj.outputs : []
  for (const out of outputs) {
    if (!out || typeof out !== 'object') continue
    const o = out as Record<string, unknown>
    if (typeof o.text === 'string' && o.text.trim() !== '') texts.push(o.text)
    if (typeof o.data === 'string' && o.data.trim() !== '') {
      const mime = (typeof o.mime_type === 'string' ? o.mime_type : typeof o.mimeType === 'string' ? o.mimeType : 'audio/mpeg').toLowerCase()
      const decoded = Buffer.from(o.data, 'base64')
      if (decoded.length > 0) {
        media = mime.startsWith('audio/l16') || mime.startsWith('audio/pcm')
          ? { data: pcm16ToWav(decoded, parsePcmSampleRate(mime)), mime: 'audio/wav' }
          : { data: decoded, mime: mime.split(';')[0]!.trim() }
      }
    }
    if (typeof o.uri === 'string' && o.uri.trim() !== '') {
      mediaUri = o.uri.trim()
      mediaMime = typeof o.mime_type === 'string' ? o.mime_type : typeof o.mimeType === 'string' ? o.mimeType : undefined
    }
  }
  return {
    id,
    status: errorMessage && status !== 'completed' ? 'failed' : status,
    ...(texts.length > 0 ? { text: texts.join('\n\n') } : {}),
    ...(media ? { media } : {}),
    ...(mediaUri ? { mediaUri } : {}),
    ...(mediaMime ? { mediaMime } : {}),
    ...(errorMessage ? { errorMessage } : {}),
  }
}
