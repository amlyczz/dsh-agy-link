import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultConfig, type PluginConfig } from '../../../src/common/types.ts'
import type { MediaArtifactResult } from '../../../src/common/media-capability-types.ts'
import { ImageService } from '../../../src/features/image/service.ts'
import {
  detectCompletedDownload,
  GeminiApiMediaBackend,
  GeminiAppMediaBackend,
  MediaCapabilityService,
  MediaJobStore,
  runWithMediaWaterfall,
  snapshotDirectoryFiles,
  sniffAudioMime,
  sniffVideoMime,
  verifyMediaArtifact,
  type MediaBackendAdapter,
} from '../../../src/features/media/index.ts'
import { GeminiDriverRegistry, type GeminiDesktopDriver } from '../../../src/runtime/gemini-app/driver.ts'
import { GeminiAppPool } from '../../../src/domain/gemini-app/pool.ts'
import { GeminiApiMediaClient, type GeminiApiFetchLike } from '../../../src/runtime/gemini-api/media-client.ts'
import { GeminiKeyPoolManager } from '../../../src/host/gemini-key-pool.ts'

const VALID_MP4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00])
const VALID_WAV = Buffer.concat([Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'ascii'), Buffer.alloc(32, 0x01)])
const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x10, 0x00, 0x00, 0x00, 0x10,
  0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x91, 0x68, 0x36,
])

test('MediaArtifactVerifier validates video/audio magic bytes and skips partial .crdownload files', async () => {
  assert.equal(sniffVideoMime(VALID_MP4), 'video/mp4')
  assert.equal(sniffAudioMime(VALID_WAV), 'audio/wav')
  assert.equal(sniffVideoMime(Buffer.from('not a video at all')), null)

  const dir = mkdtempSync(join(tmpdir(), 'dsh-media-art-'))
  try {
    const known = await snapshotDirectoryFiles(dir)
    writeFileSync(join(dir, 'clip.mp4.crdownload'), VALID_MP4)
    const partial = await detectCompletedDownload(dir, known, 'video', Date.now(), 10)
    assert.equal(partial, null)

    const goodFile = join(dir, 'clip.mp4')
    writeFileSync(goodFile, VALID_MP4)
    const detected = await detectCompletedDownload(dir, known, 'video', Date.now(), 10)
    assert.equal(detected, goodFile)

    const badFile = join(dir, 'corrupt.mp4')
    writeFileSync(badFile, 'html error page')
    const badRes = await verifyMediaArtifact(badFile, 'video')
    assert.equal(badRes.ok, false)
    assert.equal(badRes.code, 'ARTIFACT_INVALID')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('MediaJobStore persists jobs across restarts and evicts terminal jobs first', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-job-store-'))
  try {
    const store1 = new MediaJobStore(dir, 10)
    for (let i = 0; i < 11; i++) {
      store1.upsert({
        id: `job_${i}`,
        capability: 'video',
        status: i === 0 ? 'running' : 'completed',
        backend: 'gemini_api_key',
        prompt: `clip ${i}`,
        createdAt: 1000 + i,
        updatedAt: 1000 + i,
      })
    }
    const store2 = new MediaJobStore(dir, 10)
    assert.equal(store2.list(20).length, 10)
    // In-flight running job_0 must survive eviction of older completed jobs
    assert.equal(store2.get('job_0')?.status, 'running')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runWithMediaWaterfall rotates locally, enforces Cost Gate, halts on TOS_VIOLATION and UI_SELECTOR_DRIFT', async () => {
  const makeAdapter = (
    id: 'gemini_app' | 'gemini_api_key',
    cands: string[],
    runFn: (candId: string) => MediaArtifactResult,
  ): MediaBackendAdapter<string> & { cooled: string[] } => {
    const cooled: string[] = []
    return {
      id,
      cooled,
      supportedCapabilities: ['video'],
      isAvailable: () => cands.length > 0,
      listCandidates: (_cap, avoid) => cands.filter((c) => !avoid.has(c)).map((c) => ({ id: c })),
      execute: async (_cap, _req, cand) => ({ result: runFn(cand.id) }),
      recordSuccess: () => undefined,
      recordFailure: (cand) => { cooled.push(cand.id) },
    }
  }

  // 1. Local rotation within gemini_app: a1 hits quota -> cools only a1 -> a2 succeeds!
  const app1 = makeAdapter('gemini_app', ['a1', 'a2'], (c) =>
    c === 'a1'
      ? { ok: false, capability: 'video', status: 'failed', durationMs: 1, attempts: 1, code: 'QUOTA_EXHAUSTED', error: 'limit reached' }
      : { ok: true, capability: 'video', status: 'completed', durationMs: 1, attempts: 1, path: '/tmp/ok.mp4' },
  )
  const apiUnused = makeAdapter('gemini_api_key', ['k1'], () => {
    throw new Error('should not touch paid API')
  })
  const okRes = await runWithMediaWaterfall({
    capability: 'video',
    request: 'test',
    authMode: 'google_pool',
    paidMediaFallback: false,
    backendOrder: ['gemini_app', 'gemini_api_key'],
    backends: new Map([['gemini_app', app1], ['gemini_api_key', apiUnused]]),
  })
  assert.equal(okRes.ok, true)
  assert.equal(okRes.accountId, 'a2')
  assert.deepEqual(app1.cooled, ['a1'])

  // 2. All gemini_app accounts exhausted -> paid API blocked by Cost Gate!
  const appExhausted = makeAdapter('gemini_app', ['a1'], () => ({
    ok: false, capability: 'video', status: 'failed', durationMs: 1, attempts: 1, code: 'QUOTA_EXHAUSTED', error: 'limit',
  }))
  const blockedRes = await runWithMediaWaterfall({
    capability: 'video',
    request: 'test',
    authMode: 'google_pool',
    paidMediaFallback: false,
    backendOrder: ['gemini_app', 'gemini_api_key'],
    backends: new Map([['gemini_app', appExhausted], ['gemini_api_key', apiUnused]]),
  })
  assert.equal(blockedRes.ok, false)
  assert.equal(blockedRes.code, 'PAID_FALLBACK_BLOCKED')

  // 3. UI_SELECTOR_DRIFT NEVER overflows into paid API even when paidMediaFallback is true!
  const appDrift = makeAdapter('gemini_app', ['a1'], () => ({
    ok: false, capability: 'video', status: 'failed', durationMs: 1, attempts: 1, code: 'UI_SELECTOR_DRIFT', error: 'button drifted',
  }))
  const driftRes = await runWithMediaWaterfall({
    capability: 'video',
    request: 'test',
    authMode: 'google_pool',
    paidMediaFallback: true,
    backendOrder: ['gemini_app', 'gemini_api_key'],
    backends: new Map([['gemini_app', appDrift], ['gemini_api_key', apiUnused]]),
  })
  assert.equal(driftRes.ok, false)
  assert.equal(driftRes.code, 'UI_SELECTOR_DRIFT')
})

test('MediaCapabilityService async Veo job + TTS + ImageService cross-pool overflow (never on TOS)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-media-svc-'))
  try {
    const keyPool = new GeminiKeyPoolManager(dir)
    keyPool.addKey({ id: 'k_paid', apiKey: 'AIza-paid-key', alias: 'Paid' })
    const jobStore = new MediaJobStore(dir)
    const cfg: PluginConfig = {
      ...defaultConfig(),
      paidMediaFallback: true,
      mediaSyncWaitMs: 0,
      mediaOutputDir: join(dir, 'out'),
    }

    let veoPollCount = 0
    const mockFetch: GeminiApiFetchLike = async (url) => {
      if (url.includes(':predictLongRunning')) {
        return new Response(JSON.stringify({ name: 'models/veo/operations/v1', done: false }), { status: 200 })
      }
      if (url.includes('/operations/v1')) {
        veoPollCount += 1
        return new Response(JSON.stringify({
          name: 'models/veo/operations/v1',
          done: true,
          response: { generateVideoResponse: { generatedSamples: [{ video: { bytesBase64Encoded: VALID_MP4.toString('base64'), mimeType: 'video/mp4' } }] } },
        }), { status: 200 })
      }
      if (url.includes('flash-image')) {
        return new Response(JSON.stringify({
          candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: VALID_PNG.toString('base64') } }] } }],
        }), { status: 200 })
      }
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: Buffer.alloc(128, 1).toString('base64') } }] } }],
      }), { status: 200 })
    }

    const apiBackend = new GeminiApiMediaBackend({
      client: new GeminiApiMediaClient(mockFetch),
      keyPool,
      jobStore,
      getConfig: () => cfg,
      resolveOutputDir: () => join(dir, 'out'),
    })
    const mediaService = new MediaCapabilityService({ getConfig: () => cfg, jobStore, apiBackend })

    // 1. Async Veo submit returns durable jobId, then getJobStatus completes & verifies MP4!
    const started = await mediaService.generateMedia({ capability: 'video', prompt: 'flying car', aspectRatio: '16:9' })
    assert.equal(started.ok, true)
    assert.equal(started.status, 'running')
    assert.ok(started.jobId)

    const finished = await mediaService.getJobStatus(started.jobId!)
    assert.equal(finished.ok, true)
    assert.equal(finished.status, 'completed')
    assert.equal(finished.mime, 'video/mp4')
    assert.equal(veoPollCount, 1)

    // 2. TTS generates playable RIFF WAV
    const tts = await mediaService.generateMedia({ capability: 'tts', prompt: 'Hello Antigravity' })
    assert.equal(tts.ok, true)
    assert.equal(tts.mime, 'audio/wav')

    // 3. ImageService overflows when agy is missing OR agy quota exhausted, but NEVER on TOS_VIOLATION
    const imgNoBin = new ImageService({
      cfg: () => cfg,
      bin: () => null,
      run: async () => { throw new Error('agy should not run') },
      fallbackGenerate: (req, sig) => mediaService.generateImageFallback(req, sig),
    })
    const okImg = await imgNoBin.generate({ prompt: 'a square icon', aspectRatio: '1:1' })
    assert.equal(okImg.ok, true)
    assert.equal(okImg.mime, 'image/png')

    let fallbackCalledOnTos = false
    const imgTos = new ImageService({
      cfg: () => cfg,
      bin: () => '/fake/agy',
      run: async () => ({
        ok: false, text: '', toolCalls: [], subagents: [], durationMs: 5,
        code: 'AGY_ERROR', error: 'This service has been disabled in this account for violation of Terms of Service',
      }),
      fallbackGenerate: async () => { fallbackCalledOnTos = true; return null },
    })
    const tosImg = await imgTos.generate({ prompt: 'draw something' })
    assert.equal(tosImg.ok, false)
    assert.equal(fallbackCalledOnTos, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('GeminiAppMediaBackend captures isolated video downloads, Deep Research reports, and halts on TAKEOVER_REQUIRED', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-gapp-media-'))
  try {
    const dlDir = join(dir, 'incoming', 'gapp_1')
    const outDir = join(dir, 'out')
    const pool = new GeminiAppPool()
    pool.addAccount({ id: 'gapp_1', alias: 'Win Profile 1', driverKind: 'local-windows', profileDir: join(dir, 'p1') })
    const jobStore = new MediaJobStore(dir)
    const cfg: PluginConfig = { ...defaultConfig(), mediaSyncWaitMs: 5_000, mediaOutputDir: outDir }

    let mode: 'video_ok' | 'research_ok' | 'takeover' = 'video_ok'
    const fakeDriver: GeminiDesktopDriver = {
      kind: 'local-windows',
      probeCapabilities: async () => ({ platform: 'win32', driverKind: 'local-windows', taskMode: true, connectedFolders: true, backgroundDelivery: true, multiAccountMode: 'multi-profile', maxConcurrentTasks: 4, supportsDynamicProxy: true }),
      ensureRunning: async () => undefined,
      getCurrentAccount: async () => null,
      switchAccount: async () => undefined,
      dispatchTask: async (req) => ({ jobId: req.spec.jobId, startedAt: Date.now() }),
      prepareDownloadDir: () => {
        writeFileSync(join(dir, '.keep'), '')
        return dlDir
      },
      pollChatMediaTurn: async (req) => {
        if (mode === 'takeover') {
          return { phase: 'awaiting_takeover', isGenerating: false, errorMessage: 'NSSavePanel open' }
        }
        if (mode === 'research_ok') {
          return { phase: 'completed', isGenerating: false, responseText: '# Deep Research Report\n\nVerified findings.' }
        }
        if (req.triggerDownload) {
          const { mkdirSync } = await import('node:fs')
          mkdirSync(dlDir, { recursive: true })
          writeFileSync(join(dlDir, 'veo-output.mp4'), VALID_MP4)
          return { phase: 'completed', isGenerating: false, hasDownloadButton: true, downloadTriggered: true }
        }
        return { phase: 'completed', isGenerating: false, hasDownloadButton: true }
      },
    }
    const drivers = new GeminiDriverRegistry()
    drivers.register('local-windows', () => fakeDriver)

    const appBackend = new GeminiAppMediaBackend({
      pool: {
        isEnabled: () => true,
        supportedDriverKinds: () => ['local-windows'],
        getAccount: (id) => pool.getAccount(id),
        isAccountKnownSignedOut: () => false,
        selectAccountForCapability: (cap, avoid) => pool.selectAccountForCapability(cap, { avoidIds: avoid }),
        effectiveProxyFor: () => undefined,
        recordCapabilityCooldown: (id, cap, ms, reason, u) => { pool.recordCapabilityCooldown(id, cap, ms, reason, u) },
        clearCapabilityCooldown: (id, cap) => { pool.clearCapabilityCooldown(id, cap) },
        recordSuccess: (id) => { pool.recordSuccess(id) },
      },
      drivers,
      jobStore,
      getConfig: () => cfg,
      resolveOutputDir: () => outDir,
      resolveDownloadRoot: () => join(dir, 'incoming'),
      resolveWorkdir: () => dir,
      pollIntervalMs: 20,
      egressStaggerMs: 0,
    })

    const svc = new MediaCapabilityService({ getConfig: () => cfg, jobStore, appBackend })
    const vid = await svc.generateMedia({ capability: 'video', prompt: 'sunset', wait: true })
    assert.equal(vid.ok, true)
    assert.equal(vid.mime, 'video/mp4')
    assert.equal(vid.backend, 'gemini_app')

    mode = 'research_ok'
    const res = await svc.startResearch({ query: 'solid state batteries', wait: true })
    assert.equal(res.ok, true)
    assert.match(res.reportText ?? '', /Deep Research Report/)

    mode = 'takeover'
    const tk = await svc.generateMedia({ capability: 'video', prompt: 'blocked', wait: true })
    assert.equal(tk.ok, false)
    assert.equal(tk.code, 'TAKEOVER_REQUIRED')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
