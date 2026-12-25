import test from 'node:test'
import assert from 'node:assert/strict'
import {
  GeminiApiMediaClient,
  GeminiApiMediaError,
  type GeminiApiFetchLike,
} from '../../src/runtime/gemini-api/media-client.ts'
import { classifyGeminiApiHttpError, pcm16ToWav } from '../../src/runtime/gemini-api/media-parsers.ts'

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

const CREDS = {
  keyId: 'k_paid',
  apiKey: 'AIza-secret-test-key',
  proxyUrl: 'http://127.0.0.1:7890',
}

test('pcm16ToWav creates a valid RIFF/WAVE header around raw PCM16 samples', () => {
  const pcm = Buffer.alloc(480, 0x11)
  const wav = pcm16ToWav(pcm, 24_000, 1, 16)
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF')
  assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE')
  assert.equal(wav.readUInt32LE(24), 24_000)
  assert.equal(wav.readUInt32LE(40), 480)
  assert.equal(wav.length, 44 + 480)
})

test('classifyGeminiApiHttpError separates relay 404, billing 403, 429 retry-after, and TOS', () => {
  assert.equal(classifyGeminiApiHttpError(404, '{"error":{"message":"Not Found"}}').code, 'ENDPOINT_UNSUPPORTED')
  assert.equal(classifyGeminiApiHttpError(501, 'Not Implemented').code, 'ENDPOINT_UNSUPPORTED')
  assert.equal(
    classifyGeminiApiHttpError(403, '{"error":{"message":"Veo is not available on the free tier. Enable billing."}}').code,
    'BILLING_REQUIRED',
  )
  assert.equal(
    classifyGeminiApiHttpError(403, '{"error":{"message":"Account disabled for violation of Terms of Service"}}').code,
    'TOS_VIOLATION',
  )
  const rl = classifyGeminiApiHttpError(429, '{"error":{"message":"Quota exceeded"}}', '12')
  assert.equal(rl.code, 'QUOTA_EXHAUSTED')
  assert.equal(rl.retryAfterMs, 12_000)
})

test('GeminiApiMediaClient calls v1beta generateContent for image and TTS (converting PCM16 to WAV) with header auth only', async () => {
  const calls: Array<{ url: string; headers: Record<string, string>; body?: string; proxy?: string; scope?: string }> = []
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
  const pcmBytes = Buffer.alloc(64, 0x22)

  const mockFetch: GeminiApiFetchLike = async (url, init, proxyUrl, accountScope) => {
    const hdrs = (init.headers ?? {}) as Record<string, string>
    calls.push({ url, headers: hdrs, body: typeof init.body === 'string' ? init.body : undefined, proxy: proxyUrl, scope: accountScope })
    if (url.includes('flash-image')) {
      return jsonResponse(200, {
        candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: pngBytes.toString('base64') } }] } }],
      })
    }
    return jsonResponse(200, {
      candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: pcmBytes.toString('base64') } }] } }],
    })
  }

  const client = new GeminiApiMediaClient(mockFetch)
  const img = await client.generateImage(CREDS, { model: 'gemini-3.1-flash-image-preview', prompt: 'a red cat', aspectRatio: '16:9' })
  assert.equal(img.mime, 'image/png')
  assert.deepEqual(img.data, pngBytes)
  assert.equal(calls[0]!.url.includes(CREDS.apiKey), false)
  assert.equal(calls[0]!.headers['x-goog-api-key'], CREDS.apiKey)
  assert.equal(calls[0]!.proxy, CREDS.proxyUrl)
  assert.equal(calls[0]!.scope, 'gemini_key:k_paid')

  const tts = await client.generateSpeech(CREDS, { model: 'gemini-2.5-flash-preview-tts', text: 'hello world', voice: 'Kore' })
  assert.equal(tts.mime, 'audio/wav')
  assert.equal(tts.data.subarray(0, 4).toString('ascii'), 'RIFF')
  assert.equal(tts.data.length, 44 + 64)
})

test('GeminiApiMediaClient drives Veo predictLongRunning + LRO poll + download and Lyria/Research v1beta interactions', async () => {
  const seenUrls: string[] = []
  const fakeMp4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00])
  const mockFetch: GeminiApiFetchLike = async (url, init) => {
    seenUrls.push(`${init.method} ${url}`)
    if (url.endsWith(':predictLongRunning')) {
      return jsonResponse(200, { name: 'models/veo-3.0-generate-001/operations/op-123', done: false })
    }
    if (url.includes('/operations/op-123')) {
      return jsonResponse(200, {
        name: 'models/veo-3.0-generate-001/operations/op-123',
        done: true,
        response: { generateVideoResponse: { generatedSamples: [{ video: { uri: 'https://files.example/v.mp4', mimeType: 'video/mp4' } }] } },
      })
    }
    if (url === 'https://files.example/v.mp4') {
      return new Response(fakeMp4, { status: 200, headers: { 'content-type': 'video/mp4' } })
    }
    if (url.endsWith('/v1beta/interactions') && init.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { model?: string; agent?: string }
      if (body.agent) {
        return jsonResponse(200, { id: 'int-res-1', status: 'in_progress' })
      }
      return jsonResponse(200, { id: 'int-mus-1', status: 'completed', outputs: [{ mime_type: 'audio/mpeg', data: Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00').toString('base64') }] })
    }
    if (url.endsWith('/v1beta/interactions/int-res-1')) {
      return jsonResponse(200, { id: 'int-res-1', status: 'completed', outputs: [{ text: '# Findings\n\nAll verified.' }] })
    }
    return jsonResponse(404, { error: { message: 'Not Found' } })
  }

  const client = new GeminiApiMediaClient(mockFetch)
  const op = await client.startVideoGeneration(CREDS, { model: 'veo-3.0-generate-001', prompt: 'sunset drone shot', aspectRatio: '16:9' })
  assert.equal(op.name, 'models/veo-3.0-generate-001/operations/op-123')
  assert.equal(op.done, false)

  const doneOp = await client.pollVideoOperation(CREDS, op.name)
  assert.equal(doneOp.done, true)
  assert.equal(doneOp.videoUri, 'https://files.example/v.mp4')

  const dl = await client.downloadMediaUri(CREDS, doneOp.videoUri!)
  assert.equal(dl.mime, 'video/mp4')
  assert.deepEqual(dl.data, fakeMp4)

  const music = await client.startMusicGeneration(CREDS, { model: 'lyria-4', prompt: 'lo-fi chill beats', previousInteractionId: 'prev-1' })
  assert.equal(music.status, 'completed')
  assert.equal(music.media?.mime, 'audio/mpeg')

  const resStart = await client.startDeepResearch(CREDS, { agent: 'deep-research-pro-preview-12-2025', query: 'quantum computing 2026' })
  assert.equal(resStart.id, 'int-res-1')
  const resDone = await client.pollInteraction(CREDS, resStart.id)
  assert.equal(resDone.status, 'completed')
  assert.match(resDone.text ?? '', /Findings/)

  await assert.rejects(
    () => client.pollInteraction({ ...CREDS, baseUrl: 'https://relay.example.com/v1beta' }, 'missing-id'),
    (err: unknown) => err instanceof GeminiApiMediaError && err.code === 'ENDPOINT_UNSUPPORTED',
  )
  assert.ok(seenUrls.some((u) => u.includes('https://relay.example.com/v1beta/interactions/missing-id')))
})
