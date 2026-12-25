import test from 'node:test'
import assert from 'node:assert/strict'
import { bridgeAllows } from '../../src/common/bridge-tools.ts'
import { resolveConfig } from '../../src/common/config.ts'
import { defaultConfig } from '../../src/common/types.ts'
import type { MediaArtifactResult } from '../../src/common/media-capability-types.ts'
import type { MediaCapabilityService } from '../../src/features/media/index.ts'
import { parseImageCommandInput } from '../../src/host/commands/image.ts'
import { parseMediaCommandTokens, parseResearchCommandTokens } from '../../src/host/commands/media.ts'
import { dispatchCommand } from '../../src/host/commands/registry.ts'
import type { CommandDeps } from '../../src/host/commands/shared.ts'
import { defineAgyMediaTool, defineAgyResearchTool, formatMediaArtifactMarkdown } from '../../src/host/media-tools.ts'

test('MCP reverse bridge allows agy_media & agy_research while blocking recursive agy_image/agy_ask/agy_tool', () => {
  const allows = bridgeAllows('host-only', '')
  assert.equal(allows('agy_media'), true)
  assert.equal(allows('agy_research'), true)
  assert.equal(allows('agy_image'), false)
  assert.equal(allows('agy_ask'), false)
  assert.equal(allows('agy_tool'), false)
})

test('media config resolves defaults and DSH_AGY_* env overrides cleanly', () => {
  const def = resolveConfig({}, {}, {})
  assert.equal(def.mediaTool, true)
  assert.equal(def.researchTool, true)
  assert.equal(def.paidMediaFallback, false)
  assert.deepEqual(def.mediaBackendOrder, ['agy_oauth', 'gemini_app', 'gemini_api_key'])

  const overridden = resolveConfig({}, {
    DSH_AGY_PAID_MEDIA_FALLBACK: 'true',
    DSH_AGY_MEDIA_BACKEND_ORDER: 'gemini_app,gemini_api_key',
    DSH_AGY_MEDIA_SYNC_WAIT_MS: '15000',
    DSH_AGY_GEMINI_API_VIDEO_MODEL: 'veo-3.0-fast-generate-001',
  }, {})
  assert.equal(overridden.paidMediaFallback, true)
  assert.deepEqual(overridden.mediaBackendOrder, ['gemini_app', 'gemini_api_key'])
  assert.equal(overridden.mediaSyncWaitMs, 15_000)
  assert.equal(overridden.geminiApiVideoModel, 'veo-3.0-fast-generate-001')
})

test('agy_media and agy_research tools support create/start, status, cancel, and markdown formatting', async () => {
  const calls: string[] = []
  const fakeService = {
    generateMedia: async (req: { capability: string; prompt: string }): Promise<MediaArtifactResult> => {
      calls.push(`create:${req.capability}:${req.prompt}`)
      return { ok: true, capability: req.capability as 'video', status: 'running', jobId: 'job_v1', backend: 'gemini_app', durationMs: 1200, attempts: 1 }
    },
    startResearch: async (req: { query: string }): Promise<MediaArtifactResult> => {
      calls.push(`research:${req.query}`)
      return { ok: true, capability: 'deep_research', status: 'completed', jobId: 'job_r1', backend: 'gemini_api_key', path: '/tmp/report.md', mime: 'text/markdown', bytes: 2048, reportText: '# Summary\nDone.', durationMs: 3200, attempts: 1 }
    },
    getJobStatus: async (id: string): Promise<MediaArtifactResult> => {
      calls.push(`status:${id}`)
      return { ok: true, capability: 'video', status: 'completed', jobId: id, backend: 'gemini_app', path: '/tmp/clip.mp4', mime: 'video/mp4', bytes: 1024 * 1024, durationMs: 45_000, attempts: 1 }
    },
    cancelJob: (id: string): MediaArtifactResult => {
      calls.push(`cancel:${id}`)
      return { ok: true, capability: 'video', status: 'cancelled', jobId: id, durationMs: 10, attempts: 1 }
    },
    listJobs: () => [],
  } as unknown as MediaCapabilityService

  const mediaTool = defineAgyMediaTool({ mediaService: () => fakeService })
  const resTool = defineAgyResearchTool({ mediaService: () => fakeService })

  const created = await mediaTool.execute({ kind: 'video', prompt: 'neon city rain', aspectRatio: '16:9' } as never, {} as never)
  assert.match(String(created), /job_v1/)
  assert.match(String(created), /running in the background/)

  const status = await mediaTool.execute({ action: 'status', jobId: 'job_v1' } as never, {} as never)
  assert.match(String(status), /clip\.mp4/)
  assert.match(String(status), /file:\/\//)

  const cancelled = await mediaTool.execute({ action: 'cancel', jobId: 'job_v1' } as never, {} as never)
  assert.match(String(cancelled), /Cancelled/)

  const researched = await resTool.execute({ query: 'compare Veo and Lyria' } as never, {} as never)
  assert.match(String(researched), /report\.md/)
  assert.match(String(researched), /# Summary/)
  assert.deepEqual(calls, ['create:video:neon city rain', 'status:job_v1', 'cancel:job_v1', 'research:compare Veo and Lyria'])

  const runningMd = formatMediaArtifactMarkdown({ ok: true, capability: 'deep_research', status: 'running', jobId: 'jr2', durationMs: 500, attempts: 1 })
  assert.match(runningMd, /agy_research/)
})

test('slash command parsing and attachment gating for /agy video, music, research, image --backend', async () => {
  const imgParsed = parseImageCommandInput('/agy image "a fox" -a 16:9 --backend gemini_app')
  assert.equal('error' in imgParsed, false)
  if (!('error' in imgParsed)) assert.equal(imgParsed.backend, 'gemini_app')

  const vidParsed = parseMediaCommandTokens('video', '/agy video "ocean waves" -a 9:16 -d 8 --backend gemini_app --wait')
  assert.equal('error' in vidParsed, false)
  if (!('error' in vidParsed)) {
    assert.equal(vidParsed.aspectRatio, '9:16')
    assert.equal(vidParsed.durationSeconds, 8)
    assert.equal(vidParsed.backend, 'gemini_app')
    assert.equal(vidParsed.wait, true)
  }

  const musParsed = parseMediaCommandTokens('music', '/agy music "jazz piano" --genre jazz --instrumental --format wav')
  assert.equal('error' in musParsed, false)
  if (!('error' in musParsed)) {
    assert.equal(musParsed.genre, 'jazz')
    assert.equal(musParsed.vocals, false)
    assert.equal(musParsed.format, 'wav')
  }

  const resParsed = parseResearchCommandTokens('/agy research "AI hardware roadmap" --depth max --wait')
  assert.equal('error' in resParsed, false)
  if (!('error' in resParsed)) {
    assert.equal(resParsed.depth, 'max')
    assert.equal(resParsed.wait, true)
  }

  const stubDeps = {
    cfg: () => defaultConfig(),
    bin: () => null,
    version: () => null,
    auth: () => null,
    catalog: () => ({ get: () => ({ models: [] }) }) as never,
    store: () => ({}) as never,
    lastRun: () => null,
    setOverride: () => undefined,
    runDoctor: async () => '',
    mediaService: () => ({
      generateMedia: async () => ({ ok: true, capability: 'video', status: 'running', jobId: 'jv9', durationMs: 10, attempts: 1 }),
      listJobs: () => [],
    }) as unknown as MediaCapabilityService,
  } as unknown as CommandDeps

  const withImg = { attachments: [{ type: 'image', attachmentId: 'att1', mediaType: 'image/png' }] } as never
  // /agy music must reject image attachments; /agy video accepts them (I2V)
  const musicRejected = await dispatchCommand(stubDeps, { sub: 'music', arg: 'test', parts: ['music', 'test'], raw: '/agy music test', invocation: withImg })
  assert.equal(musicRejected.kind, 'error')
  assert.match(musicRejected.text ?? '', /does not accept image attachments/)

  const videoAccepted = await dispatchCommand(stubDeps, { sub: 'video', arg: 'animate', parts: ['video', 'animate'], raw: '/agy video animate', invocation: withImg })
  assert.equal(videoAccepted.kind, 'success')
  assert.match(videoAccepted.text ?? '', /jv9/)
})
