// Pure unit & edge-case tests for Gemini Developer API media parsers and
// media artifact magic-byte sniffers / validators.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  copyMediaArtifact,
  defaultMaxBytesFor,
  extForMediaMime,
  sanitizeArtifactStem,
  sniffAudioMime,
  sniffVideoMime,
  verifyMediaArtifact,
} from '../../src/features/media/artifacts.ts'
import {
  classifyGeminiApiHttpError,
  extractGenerateContentInlineMedia,
  parseInteractionResponse,
  parseVeoOperation,
  pcm16ToWav,
} from '../../src/runtime/gemini-api/media-parsers.ts'

test('classifyGeminiApiHttpError maps HTTP statuses, JSON error envelopes, Retry-After, billing, region, and TOS', () => {
  assert.equal(
    classifyGeminiApiHttpError(403, JSON.stringify({ error: { status: 'PERMISSION_DENIED', message: 'Account suspended: TOS_VIOLATION (violation of Terms of Service)' } })).code,
    'TOS_VIOLATION',
  )
  assert.equal(classifyGeminiApiHttpError(404, JSON.stringify({ error: { message: 'not found' } })).code, 'ENDPOINT_UNSUPPORTED')
  assert.equal(classifyGeminiApiHttpError(501, 'not implemented').code, 'ENDPOINT_UNSUPPORTED')

  const qNumeric = classifyGeminiApiHttpError(429, 'rate limited', '12')
  assert.equal(qNumeric.code, 'QUOTA_EXHAUSTED')
  assert.equal(qNumeric.retryAfterMs, 12_000)

  const futureDate = new Date(Date.now() + 30_000).toUTCString()
  const qDate = classifyGeminiApiHttpError(429, '{}', futureDate)
  assert.equal(qDate.code, 'QUOTA_EXHAUSTED')
  assert.ok((qDate.retryAfterMs ?? 0) > 0)

  const qBodyDelay = classifyGeminiApiHttpError(429, '{"retryDelay": "45s"}')
  assert.equal(qBodyDelay.code, 'QUOTA_EXHAUSTED')
  assert.equal(qBodyDelay.retryAfterMs, 45_000)

  const qTextDelay = classifyGeminiApiHttpError(429, 'Your quota will reset after 2m0s')
  assert.equal(qTextDelay.code, 'QUOTA_EXHAUSTED')
  assert.equal(qTextDelay.retryAfterMs, 120_000)

  assert.equal(classifyGeminiApiHttpError(403, 'Feature requires a paid tier; enable billing').code, 'BILLING_REQUIRED')
  assert.equal(classifyGeminiApiHttpError(400, 'User location is not supported for this API').code, 'REGION_UNSUPPORTED')
  assert.equal(classifyGeminiApiHttpError(401, '').code, 'AUTH_ERROR')
  assert.equal(classifyGeminiApiHttpError(403, 'forbidden').code, 'AUTH_ERROR')
  assert.equal(classifyGeminiApiHttpError(400, 'invalid argument').code, 'BAD_PARAMS')
  assert.equal(classifyGeminiApiHttpError(500, 'internal').code, 'EXECUTION_FAILED')
})

test('extractGenerateContentInlineMedia decodes camelCase/snake_case images and wraps PCM16 audio into WAV', () => {
  assert.equal(extractGenerateContentInlineMedia(null, 'image/'), null)
  assert.equal(extractGenerateContentInlineMedia({}, 'image/'), null)
  assert.equal(
    extractGenerateContentInlineMedia({ candidates: [{ content: { parts: [null, { inlineData: { mimeType: 'text/plain', data: 'aGk=' } }] } }] }, 'image/'),
    null,
  )

  const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64')
  const img = extractGenerateContentInlineMedia(
    { candidates: [{ content: { parts: [{ inline_data: { mime_type: 'IMAGE/PNG; charset=binary', data: pngB64 } }] } }] },
    'image/',
  )
  assert.equal(img?.mime, 'image/png')
  assert.equal(img?.data.length, 4)

  // PCM16 -> 44-byte RIFF/WAVE header + payload, with custom sample rate and fallback rate
  const pcmB64 = Buffer.alloc(16).toString('base64')
  const wav = extractGenerateContentInlineMedia(
    { candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=48000', data: pcmB64 } }] } }] },
    'audio/',
  )
  assert.equal(wav?.mime, 'audio/wav')
  assert.equal(wav?.data.length, 60)
  assert.equal(wav?.data.readUInt32LE(24), 48_000)

  const wavFallback = extractGenerateContentInlineMedia(
    { candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=9999999', data: pcmB64 } }] } }] },
    'audio/',
  )
  assert.equal(wavFallback?.data.readUInt32LE(24), 24_000)
  assert.equal(pcm16ToWav(Buffer.alloc(4)).subarray(0, 4).toString('ascii'), 'RIFF')
})

test('parseVeoOperation and parseInteractionResponse handle errors, URIs, inline bytes, and status aliases', () => {
  assert.equal(parseVeoOperation(null), null)
  assert.deepEqual(parseVeoOperation({ name: 'op/1', error: { message: 'blocked', code: 7 } }), {
    name: 'op/1', done: true, errorMessage: 'blocked', errorCode: 7,
  })
  assert.equal(parseVeoOperation({ name: 'op/2', error: {} })?.errorMessage, 'Veo operation failed')
  assert.equal(
    parseVeoOperation({ name: 'op/3', done: true, response: { generateVideoResponse: { generatedSamples: [null, { video: { uri: 'https://v.test/a.mp4', mimeType: 'video/mp4' } }] } } })?.videoUri,
    'https://v.test/a.mp4',
  )
  assert.equal(
    parseVeoOperation({ name: 'op/4', done: true, response: { videos: [{ bytesBase64Encoded: Buffer.from('vid').toString('base64') }] } })?.videoBytes?.toString(),
    'vid',
  )
  assert.deepEqual(parseVeoOperation({ name: 'op/5', done: false }), { name: 'op/5', done: false })

  assert.equal(parseInteractionResponse(null), null)
  assert.equal(parseInteractionResponse({ name: 'int/1', status: 'succeeded', outputs: [{ text: 'part 1' }, { text: 'part 2' }] })?.text, 'part 1\n\npart 2')
  assert.equal(parseInteractionResponse({ id: 'int/2', status: 'canceled', error: 'user stop' })?.status, 'failed')
  assert.equal(parseInteractionResponse({ id: 'int/3', status: 'cancelled' })?.status, 'cancelled')
  assert.equal(parseInteractionResponse({ id: 'int/4', status: 'error', error: { message: 'oops' } })?.errorMessage, 'oops')
  const pcmInter = parseInteractionResponse({
    id: 'int/5',
    status: 'done',
    outputs: [{ data: Buffer.alloc(8).toString('base64'), mime_type: 'audio/l16;rate=16000' }],
  })
  assert.equal(pcmInter?.media?.mime, 'audio/wav')
  const uriInter = parseInteractionResponse({
    id: 'int/6',
    status: 'completed',
    outputs: [null, { uri: 'https://a.test/out.mp3', mimeType: 'audio/mpeg' }],
  })
  assert.equal(uriInter?.mediaUri, 'https://a.test/out.mp3')
  assert.equal(uriInter?.mediaMime, 'audio/mpeg')
})

test('sniffVideoMime, sniffAudioMime, and verifyMediaArtifact cover container formats and rejection branches', async (t) => {
  assert.equal(sniffVideoMime(Buffer.alloc(4)), null)
  assert.equal(sniffVideoMime(Buffer.from('\x00\x00\x00\x18ftypqt  \x00\x00\x00\x00', 'latin1')), 'video/quicktime')
  assert.equal(sniffVideoMime(Buffer.from('\x00\x00\x00\x18ftypisom\x00\x00\x00\x00', 'latin1')), 'video/mp4')
  assert.equal(sniffVideoMime(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0])), 'video/webm')
  assert.equal(sniffVideoMime(Buffer.from('GIF89a000000', 'latin1')), 'image/gif')
  assert.equal(sniffVideoMime(Buffer.from('RIFF\x00\x00\x00\x00AVI ', 'latin1')), 'video/x-msvideo')
  assert.equal(sniffVideoMime(Buffer.from('0123456789abcdef', 'latin1')), null)

  assert.equal(sniffAudioMime(Buffer.alloc(2)), null)
  assert.equal(sniffAudioMime(Buffer.from('RIFF\x00\x00\x00\x00WAVE', 'latin1')), 'audio/wav')
  assert.equal(sniffAudioMime(Buffer.from('ID3\x03\x00', 'latin1')), 'audio/mpeg')
  assert.equal(sniffAudioMime(Buffer.from([0xff, 0xf1, 0x50, 0x80])), 'audio/aac')
  assert.equal(sniffAudioMime(Buffer.from([0xff, 0xfb, 0x90, 0x00])), 'audio/mpeg')
  assert.equal(sniffAudioMime(Buffer.from('OggS\x00\x02', 'latin1')), 'audio/ogg')
  assert.equal(sniffAudioMime(Buffer.from('fLaC\x00\x00', 'latin1')), 'audio/flac')
  assert.equal(sniffAudioMime(Buffer.from('\x00\x00\x00\x18ftypM4A \x00\x00\x00\x00', 'latin1')), 'audio/mp4')
  assert.equal(sniffAudioMime(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0])), 'audio/webm')
  assert.equal(sniffAudioMime(Buffer.from('nope!', 'latin1')), null)

  assert.ok(defaultMaxBytesFor('video') > defaultMaxBytesFor('tts'))
  assert.ok(defaultMaxBytesFor('tts') > defaultMaxBytesFor('deep_research'))

  const dir = mkdtempSync(join(tmpdir(), 'agy-art-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const missingRes = await verifyMediaArtifact(join(dir, 'missing.mp4'), 'video')
  assert.equal(missingRes.ok, false)
  if (!missingRes.ok) assert.equal(missingRes.code, 'ARTIFACT_NOT_FOUND')
  const emptyFile = join(dir, 'empty.mp4')
  writeFileSync(emptyFile, '')
  const emptyRes = await verifyMediaArtifact(emptyFile, 'video')
  assert.equal(emptyRes.ok, false)
  if (!emptyRes.ok) assert.equal(emptyRes.code, 'ARTIFACT_INVALID')
  const bigFile = join(dir, 'big.md')
  writeFileSync(bigFile, 'x'.repeat(100))
  const bigRes = await verifyMediaArtifact(bigFile, 'deep_research', { maxBytes: 10 })
  assert.equal(bigRes.ok, false)
  if (!bigRes.ok) assert.equal(bigRes.code, 'ARTIFACT_INVALID')
  const pdfDoc = join(dir, 'r.pdf')
  writeFileSync(pdfDoc, '%PDF-1.4')
  const okPdf = await verifyMediaArtifact(pdfDoc, 'deep_research')
  assert.equal(okPdf.ok, true)
  if (okPdf.ok) assert.equal(okPdf.artifact.mime, 'application/pdf')
  const htmlDoc = join(dir, 'r.html')
  writeFileSync(htmlDoc, '<html></html>')
  const okHtml = await verifyMediaArtifact(htmlDoc, 'deep_research')
  assert.equal(okHtml.ok, true)
  if (okHtml.ok) assert.equal(okHtml.artifact.mime, 'text/html')

  // Invalid video/audio magic bytes, extForMediaMime, sanitizeArtifactStem, copyMediaArtifact
  const badVid = join(dir, 'bad.mp4')
  writeFileSync(badVid, 'not-a-video-at-all')
  assert.equal((await verifyMediaArtifact(badVid, 'video')).ok, false)
  const badAud = join(dir, 'bad.wav')
  writeFileSync(badAud, 'not-audio-at-all')
  assert.equal((await verifyMediaArtifact(badAud, 'tts')).ok, false)
  const goodAud = join(dir, 'ok.mp3')
  writeFileSync(goodAud, Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00', 'latin1'))
  const okAud = await verifyMediaArtifact(goodAud, 'music')
  assert.equal(okAud.ok, true)
  assert.equal(extForMediaMime('video/quicktime', 'mp4'), 'mov')
  assert.equal(extForMediaMime('audio/ogg', 'wav'), 'ogg')
  assert.equal(extForMediaMime('audio/flac', 'wav'), 'flac')
  assert.equal(extForMediaMime('audio/webm', 'wav'), 'webm')
  assert.equal(extForMediaMime('text/markdown', 'txt'), 'md')
  assert.equal(extForMediaMime('application/octet-stream', 'bin'), 'bin')
  assert.match(sanitizeArtifactStem('  Hello World!  ', 'fallback'), /^Hello-World|^hello/i)
  assert.match(sanitizeArtifactStem('   ', 'fallback'), /^fallback/)
  const copiedSame = await copyMediaArtifact(goodAud, goodAud)
  assert.equal(copiedSame, goodAud)
})
