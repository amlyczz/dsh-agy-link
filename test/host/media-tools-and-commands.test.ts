import test from 'node:test'
import assert from 'node:assert/strict'
import { bridgeAllows } from '../../src/common/bridge-tools.ts'
import { resolveConfig } from '../../src/common/config.ts'
import { RoutingChangeBus } from '../../src/common/routing-bus.ts'
import { defaultConfig, type PluginConfig } from '../../src/common/types.ts'
import type { MediaArtifactResult } from '../../src/common/media-capability-types.ts'
import { MediaCapabilityService, MediaJobStore } from '../../src/features/media/index.ts'
import { parseImageCommandInput } from '../../src/host/commands/image.ts'
import { parseMediaCommandTokens, parseResearchCommandTokens } from '../../src/host/commands/media.ts'
import { dispatchCommand } from '../../src/host/commands/registry.ts'
import type { CommandDeps } from '../../src/host/commands/command-context.ts'
import { defineAgyMediaTool, defineAgyResearchTool, formatMediaArtifactMarkdown } from '../../src/host/media-tools.ts'
import { mountHostTools } from '../../src/host/plugin-wiring.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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
  assert.equal(def.mediaTool, false)
  assert.equal(def.researchTool, false)
  assert.equal(def.paidMediaFallback, false)
  assert.deepEqual(def.mediaBackendOrder, ['agy_oauth', 'gemini_app', 'gemini_api_key'])

  const overridden = resolveConfig({}, {
    DSH_AGY_MEDIA_TOOL: 'true',
    DSH_AGY_RESEARCH_TOOL: 'true',
    DSH_AGY_PAID_MEDIA_FALLBACK: 'true',
    DSH_AGY_MEDIA_BACKEND_ORDER: 'gemini_app,gemini_api_key',
    DSH_AGY_MEDIA_SYNC_WAIT_MS: '15000',
    DSH_AGY_GEMINI_API_VIDEO_MODEL: 'veo-3.0-fast-generate-001',
  }, {})
  assert.equal(overridden.mediaTool, true)
  assert.equal(overridden.researchTool, true)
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

test('mountHostTools gates agy_media/agy_research/fallback agy_image on experimental flags AND Cost-Gate authorized backends', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-host-tools-gate-'))
  try {
    let cfg: PluginConfig = { ...defaultConfig(), enabled: true, authMode: 'google_pool', imageTool: true, mediaTool: false, researchTool: false, paidMediaFallback: false }
    let appReady = false
    let apiReady = true
    const mediaService = new MediaCapabilityService({
      getConfig: () => cfg,
      jobStore: new MediaJobStore(dir),
      appBackend: {
        id: 'gemini_app',
        supportedCapabilities: ['image', 'video', 'music', 'deep_research'],
        isAvailable: () => appReady,
        listCandidates: () => [],
        recordSuccess: () => {},
        recordFailure: () => {},
        execute: async () => ({ result: { ok: false, capability: 'video', status: 'failed', durationMs: 0, attempts: 0 } }),
      } as never,
      apiBackend: {
        id: 'gemini_api_key',
        supportedCapabilities: ['image', 'video', 'music', 'tts', 'deep_research'],
        isAvailable: () => apiReady,
        listCandidates: () => [],
        recordSuccess: () => {},
        recordFailure: () => {},
        execute: async () => ({ result: { ok: false, capability: 'video', status: 'failed', durationMs: 0, attempts: 0 } }),
      } as never,
    })

    const registered = new Set<string>()
    let noteToolsChangedCount = 0
    const routingBus = new RoutingChangeBus()
    const fakeToolsSvc = {
      register(tool: { name: string }) {
        registered.add(tool.name)
        return () => { registered.delete(tool.name) }
      },
    }
    let cleanupInject: (() => void) | undefined
    const fakeCtx = {
      inject(_deps: string[], cb: (sub: unknown) => () => void) {
        cleanupInject = cb({
          get: (k: string) => (k === 'tools' ? fakeToolsSvc : undefined),
          on: () => () => {},
        })
      },
    }

    const hostTools = mountHostTools(
      fakeCtx as never,
      {
        getConfig: () => cfg,
        bin: () => null,
        version: () => null,
        resolveVersion: async () => null,
        pool: {} as never,
        geminiKeys: {} as never,
        catalog: { get: () => ({ models: [] }) } as never,
        imageService: {} as never,
        mediaService,
        runs: {} as never,
        log: () => {},
        semaphore: { acquire: async () => () => {} } as never,
        readEffortUnsupported: () => new Set(),
        rememberEffortUnsupported: () => {},
        setMirrorToolCheck: () => {},
        routingBus,
        bridgeState: { bridge: { noteToolsChanged: () => { noteToolsChangedCount++ } } },
      } as never,
      () => false,
    )

    // 1. Default opt-in flags false + API key blocked by Cost Gate -> nothing registered
    assert.deepEqual([...registered].sort(), [])

    // 2. Opt in to experimental tools while Gemini App is off and paidMediaFallback is false -> still blocked by Cost Gate!
    cfg = { ...cfg, mediaTool: true, researchTool: true }
    hostTools.syncTools()
    assert.deepEqual([...registered].sort(), [], 'blocked paid API key alone must never expose agy_media/agy_research/agy_image')

    // 3. Explicitly authorize paidMediaFallback -> all three register immediately
    cfg = { ...cfg, paidMediaFallback: true }
    hostTools.syncTools()
    assert.deepEqual([...registered].sort(), ['agy_image', 'agy_media', 'agy_research'])

    // 4. Disable paidMediaFallback, enable Gemini App -> routingBus hot-syncs and notifies MCP bridge
    cfg = { ...cfg, paidMediaFallback: false }
    hostTools.syncTools()
    assert.deepEqual([...registered].sort(), [])
    appReady = true
    routingBus.notify()
    assert.deepEqual([...registered].sort(), ['agy_image', 'agy_media', 'agy_research'])
    assert.equal(noteToolsChangedCount, 1)

    // 5. Disable Gemini App again -> tools unregister cleanly and notify MCP bridge
    appReady = false
    apiReady = false
    routingBus.notify()
    assert.deepEqual([...registered].sort(), [])
    assert.equal(noteToolsChangedCount, 2)

    cleanupInject?.()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
