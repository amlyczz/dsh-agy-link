// Pure-fetch Gemini Developer API (`v1beta`) media & Interactions REST client.
// Zero SDK dependencies, injectable fetch (host injects proxy- & account-isolated
// `agyFetch`), and strict `x-goog-api-key` header auth (never leaks keys in URLs).

import { readFile } from 'node:fs/promises'
import { extname } from 'node:path'
import type { MediaErrorCode } from '../../common/media-capability-types.ts'
import {
  classifyGeminiApiHttpError,
  extractGenerateContentInlineMedia,
  parseInteractionResponse,
  parseVeoOperation,
  type ExtractedInlineMedia,
  type ParsedInteraction,
  type ParsedVeoOperation,
} from './media-parsers.ts'

export const DEFAULT_GEMINI_API_BASE = 'https://generativelanguage.googleapis.com'

export interface GeminiApiRequestCredentials {
  readonly keyId: string
  readonly apiKey: string
  readonly baseUrl?: string
  readonly proxyUrl?: string
}

export type GeminiApiFetchLike = (
  url: string,
  init: RequestInit,
  proxyUrl?: string,
  accountScope?: string,
  timeoutMs?: number,
) => Promise<Response>

export class GeminiApiMediaError extends Error {
  readonly code: MediaErrorCode
  readonly status?: number
  readonly retryAfterMs?: number

  constructor(code: MediaErrorCode, message: string, opts: { status?: number; retryAfterMs?: number } = {}) {
    super(message)
    this.name = 'GeminiApiMediaError'
    this.code = code
    if (opts.status !== undefined) this.status = opts.status
    if (opts.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs
  }
}

function normalizeBaseUrl(raw?: string): string {
  const clean = (raw ?? '').trim().replace(/\/+$/, '')
  if (!clean) return DEFAULT_GEMINI_API_BASE
  return clean.replace(/\/v1(?:beta)?$/i, '')
}

function guessMimeFromPath(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case '.png': return 'image/png'
    case '.jpg':
    case '.jpeg': return 'image/jpeg'
    case '.webp': return 'image/webp'
    case '.gif': return 'image/gif'
    case '.mp3': return 'audio/mpeg'
    case '.wav': return 'audio/wav'
    case '.m4a': return 'audio/mp4'
    case '.ogg': return 'audio/ogg'
    case '.flac': return 'audio/flac'
    default: return 'application/octet-stream'
  }
}

async function readBase64File(filePath: string): Promise<{ mimeType: string; data: string }> {
  const buf = await readFile(filePath)
  return { mimeType: guessMimeFromPath(filePath), data: buf.toString('base64') }
}

const defaultFetch: GeminiApiFetchLike = (url, init) => globalThis.fetch(url, init)

export class GeminiApiMediaClient {
  private readonly fetchImpl: GeminiApiFetchLike

  constructor(fetchImpl: GeminiApiFetchLike = defaultFetch) {
    this.fetchImpl = fetchImpl
  }

  private async requestJson(
    creds: GeminiApiRequestCredentials,
    path: string,
    init: { method: 'GET' | 'POST'; body?: unknown; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<unknown> {
    const base = normalizeBaseUrl(creds.baseUrl)
    const cleanPath = path.startsWith('/') ? path : `/${path}`
    const url = `${base}${cleanPath}`
    const headers: Record<string, string> = {
      'x-goog-api-key': creds.apiKey,
      Accept: 'application/json',
    }
    let bodyStr: string | undefined
    if (init.body !== undefined) {
      headers['Content-Type'] = 'application/json'
      bodyStr = JSON.stringify(init.body)
    }
    let res: Response
    try {
      res = await this.fetchImpl(
        url,
        {
          method: init.method,
          headers,
          ...(bodyStr !== undefined ? { body: bodyStr } : {}),
          ...(init.signal ? { signal: init.signal } : {}),
        },
        creds.proxyUrl,
        `gemini_key:${creds.keyId}`,
        init.timeoutMs ?? 120_000,
      )
    } catch (err) {
      if (init.signal?.aborted) {
        throw new GeminiApiMediaError('ABORTED', 'Gemini API request aborted')
      }
      const msg = err instanceof Error ? err.message : String(err)
      throw new GeminiApiMediaError(/timeout|aborted/i.test(msg) ? 'TIMEOUT' : 'EXECUTION_FAILED', msg)
    }
    const text = await res.text()
    if (!res.ok) {
      const classified = classifyGeminiApiHttpError(res.status, text, res.headers.get('retry-after'))
      throw new GeminiApiMediaError(classified.code, classified.message, {
        status: res.status,
        ...(classified.retryAfterMs !== undefined ? { retryAfterMs: classified.retryAfterMs } : {}),
      })
    }
    try {
      return text.trim() ? JSON.parse(text) : {}
    } catch (err) {
      throw new GeminiApiMediaError(
        'EXECUTION_FAILED',
        `Invalid JSON from Gemini API: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  async generateImage(
    creds: GeminiApiRequestCredentials,
    req: {
      readonly model: string
      readonly prompt: string
      readonly aspectRatio?: string
      readonly imagePaths?: readonly string[]
      readonly timeoutMs?: number
      readonly signal?: AbortSignal
    },
  ): Promise<ExtractedInlineMedia> {
    const parts: Array<Record<string, unknown>> = []
    for (const refPath of req.imagePaths ?? []) {
      const inline = await readBase64File(refPath)
      parts.push({ inlineData: inline })
    }
    parts.push({ text: req.prompt })

    const generationConfig: Record<string, unknown> = {
      responseModalities: ['IMAGE', 'TEXT'],
      ...(req.aspectRatio ? { imageConfig: { aspectRatio: req.aspectRatio } } : {}),
    }
    const json = await this.requestJson(creds, `/v1beta/models/${encodeURIComponent(req.model)}:generateContent`, {
      method: 'POST',
      body: { contents: [{ role: 'user', parts }], generationConfig },
      timeoutMs: req.timeoutMs ?? 120_000,
      ...(req.signal ? { signal: req.signal } : {}),
    })
    const media = extractGenerateContentInlineMedia(json, 'image/')
    if (!media) {
      throw new GeminiApiMediaError('ARTIFACT_NOT_FOUND', `Gemini API (${req.model}) returned no image data`)
    }
    return media
  }

  async generateSpeech(
    creds: GeminiApiRequestCredentials,
    req: {
      readonly model: string
      readonly text: string
      readonly voice?: string
      readonly style?: string
      readonly timeoutMs?: number
      readonly signal?: AbortSignal
    },
  ): Promise<ExtractedInlineMedia> {
    const prompt = req.style ? `[Style: ${req.style}]\n${req.text}` : req.text
    const speechConfig: Record<string, unknown> = req.voice
      ? { voiceConfig: { prebuiltVoiceConfig: { voiceName: req.voice } } }
      : {}
    const json = await this.requestJson(creds, `/v1beta/models/${encodeURIComponent(req.model)}:generateContent`, {
      method: 'POST',
      body: {
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          ...(Object.keys(speechConfig).length > 0 ? { speechConfig } : {}),
        },
      },
      timeoutMs: req.timeoutMs ?? 120_000,
      ...(req.signal ? { signal: req.signal } : {}),
    })
    const media = extractGenerateContentInlineMedia(json, 'audio/')
    if (!media) {
      throw new GeminiApiMediaError('ARTIFACT_NOT_FOUND', `Gemini API (${req.model}) returned no audio data`)
    }
    return media
  }

  async startVideoGeneration(
    creds: GeminiApiRequestCredentials,
    req: {
      readonly model: string
      readonly prompt: string
      readonly aspectRatio?: string
      readonly durationSeconds?: number
      readonly imagePath?: string
      readonly signal?: AbortSignal
    },
  ): Promise<ParsedVeoOperation> {
    const instance: Record<string, unknown> = { prompt: req.prompt }
    if (req.imagePath) {
      const ref = await readBase64File(req.imagePath)
      instance.image = { bytesBase64Encoded: ref.data, mimeType: ref.mimeType }
    }
    const parameters: Record<string, unknown> = {
      ...(req.aspectRatio ? { aspectRatio: req.aspectRatio } : {}),
      ...(req.durationSeconds ? { durationSeconds: req.durationSeconds } : {}),
    }
    const json = await this.requestJson(creds, `/v1beta/models/${encodeURIComponent(req.model)}:predictLongRunning`, {
      method: 'POST',
      body: {
        instances: [instance],
        ...(Object.keys(parameters).length > 0 ? { parameters } : {}),
      },
      timeoutMs: 60_000,
      ...(req.signal ? { signal: req.signal } : {}),
    })
    const op = parseVeoOperation(json)
    if (!op || (!op.name && !op.done)) {
      throw new GeminiApiMediaError('EXECUTION_FAILED', 'Veo API returned no operation handle')
    }
    return op
  }

  async pollVideoOperation(
    creds: GeminiApiRequestCredentials,
    operationName: string,
    signal?: AbortSignal,
  ): Promise<ParsedVeoOperation> {
    const cleanOp = operationName.replace(/^\/+/, '').replace(/^v1beta\//, '')
    const json = await this.requestJson(creds, `/v1beta/${cleanOp}`, {
      method: 'GET',
      timeoutMs: 30_000,
      ...(signal ? { signal } : {}),
    })
    const op = parseVeoOperation(json)
    if (!op) throw new GeminiApiMediaError('EXECUTION_FAILED', 'Malformed Veo operation response')
    return op
  }

  async startMusicGeneration(
    creds: GeminiApiRequestCredentials,
    req: {
      readonly model: string
      readonly prompt: string
      readonly genre?: string
      readonly durationSeconds?: number
      readonly vocals?: boolean
      readonly format?: 'mp3' | 'wav'
      readonly audioPaths?: readonly string[]
      readonly previousInteractionId?: string
      readonly signal?: AbortSignal
    },
  ): Promise<ParsedInteraction> {
    const promptBits = [req.prompt]
    if (req.genre) promptBits.push(`Genre: ${req.genre}`)
    if (req.durationSeconds) promptBits.push(`Target duration: ${req.durationSeconds}s`)
    if (req.vocals === false) promptBits.push('Instrumental only, no vocals.')
    const inputItems: Array<Record<string, unknown>> = [{ type: 'text', text: promptBits.join('\n') }]
    for (const audioPath of req.audioPaths ?? []) {
      const ref = await readBase64File(audioPath)
      inputItems.push({ type: 'audio', mime_type: ref.mimeType, data: ref.data })
    }
    const body: Record<string, unknown> = {
      model: req.model,
      input: inputItems.length === 1 ? promptBits.join('\n') : inputItems,
      background: true,
      ...(req.previousInteractionId ? { previous_interaction_id: req.previousInteractionId } : {}),
      ...(req.format ? { generation_config: { response_mime_type: req.format === 'wav' ? 'audio/wav' : 'audio/mpeg' } } : {}),
    }
    const json = await this.requestJson(creds, '/v1beta/interactions', {
      method: 'POST',
      body,
      timeoutMs: 90_000,
      ...(req.signal ? { signal: req.signal } : {}),
    })
    const parsed = parseInteractionResponse(json)
    if (!parsed || (!parsed.id && parsed.status !== 'completed')) {
      throw new GeminiApiMediaError('EXECUTION_FAILED', 'Lyria Interactions API returned no interaction id')
    }
    return parsed
  }

  async startDeepResearch(
    creds: GeminiApiRequestCredentials,
    req: {
      readonly agent: string
      readonly query: string
      readonly signal?: AbortSignal
    },
  ): Promise<ParsedInteraction> {
    const json = await this.requestJson(creds, '/v1beta/interactions', {
      method: 'POST',
      body: { agent: req.agent, input: req.query, background: true },
      timeoutMs: 60_000,
      ...(req.signal ? { signal: req.signal } : {}),
    })
    const parsed = parseInteractionResponse(json)
    if (!parsed || (!parsed.id && parsed.status !== 'completed')) {
      throw new GeminiApiMediaError('EXECUTION_FAILED', 'Deep Research Interactions API returned no interaction id')
    }
    return parsed
  }

  async pollInteraction(
    creds: GeminiApiRequestCredentials,
    interactionId: string,
    signal?: AbortSignal,
  ): Promise<ParsedInteraction> {
    const cleanId = interactionId.replace(/^\/+/, '').replace(/^v1beta\/interactions\//, '')
    const json = await this.requestJson(creds, `/v1beta/interactions/${encodeURIComponent(cleanId)}`, {
      method: 'GET',
      timeoutMs: 30_000,
      ...(signal ? { signal } : {}),
    })
    const parsed = parseInteractionResponse(json)
    if (!parsed) throw new GeminiApiMediaError('EXECUTION_FAILED', 'Malformed Interactions poll response')
    return parsed
  }

  async downloadMediaUri(
    creds: GeminiApiRequestCredentials,
    uri: string,
    signal?: AbortSignal,
    timeoutMs = 120_000,
  ): Promise<ExtractedInlineMedia> {
    let res: Response
    try {
      res = await this.fetchImpl(
        uri,
        {
          method: 'GET',
          headers: { 'x-goog-api-key': creds.apiKey },
          ...(signal ? { signal } : {}),
        },
        creds.proxyUrl,
        `gemini_key:${creds.keyId}`,
        timeoutMs,
      )
    } catch (err) {
      if (signal?.aborted) throw new GeminiApiMediaError('ABORTED', 'Media download aborted')
      throw new GeminiApiMediaError('EXECUTION_FAILED', err instanceof Error ? err.message : String(err))
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      const classified = classifyGeminiApiHttpError(res.status, text, res.headers.get('retry-after'))
      throw new GeminiApiMediaError(classified.code, classified.message, {
        status: res.status,
        ...(classified.retryAfterMs !== undefined ? { retryAfterMs: classified.retryAfterMs } : {}),
      })
    }
    const ab = await res.arrayBuffer()
    const data = Buffer.from(ab)
    if (data.length === 0) {
      throw new GeminiApiMediaError('ARTIFACT_INVALID', 'Downloaded media payload is empty')
    }
    const mime = (res.headers.get('content-type') ?? 'application/octet-stream').split(';')[0]!.trim().toLowerCase()
    return { data, mime }
  }
}
