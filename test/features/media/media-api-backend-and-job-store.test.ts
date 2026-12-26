// Unit & edge-case tests for MediaJobStore, GeminiApiMediaBackend, and
// gemini-api-settlement (veo LRO, lyria music, deep research, image, tts).
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { defaultConfig } from '../../../src/common/types.ts'
import type { MediaCapability, MediaJobRecord } from '../../../src/common/media-capability-types.ts'
import type { StoredGeminiKey } from '../../../src/domain/keys/selection.ts'
import { GeminiApiMediaBackend, type GeminiKeyPoolPort } from '../../../src/features/media/gemini-api-backend.ts'
import {
  mediaJobRecordToResult,
  persistAndVerifyBinary,
  settleApiInteraction,
  settleVeoApiOperation,
} from '../../../src/features/media/gemini-api-settlement.ts'
import { MediaJobStore } from '../../../src/features/media/job-store.ts'
import { GeminiApiMediaError, type GeminiApiMediaClient } from '../../../src/runtime/gemini-api/media-client.ts'

// Minimal valid 1x1 PNG (67 bytes).
const VALID_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489' +
    '0000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
)
const VALID_WAV = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00', 'latin1')
const VALID_MP4 = Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0])
const VALID_MP3 = Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00\x00\x00', 'latin1')

function makeTempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeKey(overrides: Partial<StoredGeminiKey> = {}): StoredGeminiKey {
  return {
    id: 'gkey-1',
    alias: 'Key 1',
    apiKey: 'AIzaSy-test-key',
    enabled: true,
    createdAt: 1000,
    ...overrides,
  }
}

function makeKeyPool(keys: StoredGeminiKey[]): GeminiKeyPoolPort & {
  successes: Array<{ keyId: string; cap: MediaCapability }>
  failures: Array<{ keyId: string; cap: MediaCapability; durationMs: number; reason: string; unsupported?: boolean }>
} {
  const successes: Array<{ keyId: string; cap: MediaCapability }> = []
  const failures: Array<{ keyId: string; cap: MediaCapability; durationMs: number; reason: string; unsupported?: boolean }> = []
  return {
    successes,
    failures,
    hasEnabledKey: () => keys.some((k) => k.enabled),
    getKey: (id) => keys.find((k) => k.id === id),
    selectKeyForCapability: (_cap, _now, avoid) => keys.find((k) => k.enabled && !(avoid ?? []).includes(k.id)),
    recordCapabilityCooldown: (keyId, cap, durationMs, reason, unsupported) => {
      failures.push({ keyId, cap, durationMs, reason, ...(unsupported === undefined ? {} : { unsupported }) })
    },
    recordCapabilitySuccess: (keyId, cap) => { successes.push({ keyId, cap }) },
  }
}

function makeJob(id: string, overrides: Partial<MediaJobRecord> = {}): MediaJobRecord {
  return {
    id,
    capability: 'video',
    status: 'running',
    backend: 'gemini_api_key',
    accountId: 'gkey-1',
    prompt: 'a cat surfing',
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  }
}

test('MediaJobStore: normalizes corrupt records, persists >30 jobs, evicts terminal first and caps active', (t) => {
  const dir = makeTempDir(t, 'agy-job-store-')
  // Pre-seed with invalid JSON to verify resilient load
  writeFileSync(join(dir, 'media-jobs.json'), '{broken json', 'utf8')
  const broken = new MediaJobStore(dir)
  assert.deepEqual(broken.list(), [])

  // Pre-seed with mix of valid + invalid entries
  writeFileSync(
    join(dir, 'media-jobs.json'),
    JSON.stringify({
      version: 1,
      jobs: [
        null,
        { id: '', capability: 'video', status: 'running', backend: 'gemini_api_key', prompt: 'x' },
        { id: 'bad-cap', capability: 'unknown', status: 'running', backend: 'gemini_api_key', prompt: 'x' },
        {
          id: 'ok-1',
          capability: 'deep_research',
          status: 'completed',
          backend: 'gemini_api_key',
          accountId: 'gkey-1',
          remoteInteractionId: 'int-1',
          params: { agent: 'deep-research-pro' },
          artifactPath: '/tmp/report.md',
          audioPath: '/tmp/a.wav',
          mime: 'text/markdown',
          bytes: 42,
          width: 10,
          height: 20,
          durationSec: 5,
          reportText: '# Report',
          errorCode: 'TIMEOUT',
          error: 'none',
          prompt: 'research',
          createdAt: 10,
          updatedAt: 20,
          completedAt: 30,
        },
      ],
    }),
    'utf8',
  )
  const loaded = new MediaJobStore(dir)
  const rec = loaded.get('ok-1')
  assert.ok(rec)
  assert.equal(rec.reportText, '# Report')
  assert.equal(rec.width, 10)
  assert.equal(loaded.get('bad-cap'), undefined)
  assert.equal(loaded.patch('missing', { status: 'failed' }), undefined)
  assert.equal(loaded.delete('missing'), false)
  assert.equal(loaded.delete('ok-1'), true)

  // Verify >30 persistence (must not truncate at default list limit 30)
  const dir2 = makeTempDir(t, 'agy-job-store-40-')
  const store40 = new MediaJobStore(dir2, 50)
  for (let i = 0; i < 40; i++) {
    store40.upsert(makeJob(`j-${i}`, { updatedAt: 1000 + i }))
  }
  const reloaded40 = new MediaJobStore(dir2, 50)
  assert.equal(reloaded40.list(50).length, 40)

  // Verify eviction prefers terminal jobs first and stays strictly bounded even when all are running
  const dir3 = makeTempDir(t, 'agy-job-store-evict-')
  const bounded = new MediaJobStore(dir3, 10)
  bounded.upsert(makeJob('term-old', { status: 'completed', updatedAt: 1 }))
  for (let i = 0; i < 12; i++) {
    bounded.upsert(makeJob(`run-${i}`, { status: 'running', updatedAt: 100 + i }))
  }
  assert.equal(bounded.list(20).length, 10)
  assert.equal(bounded.get('term-old'), undefined, 'terminal job evicted first')
  assert.equal(bounded.get('run-0'), undefined, 'oldest active jobs evicted once terminal pool is exhausted')
  assert.ok(bounded.get('run-11'))
})

test('persistAndVerifyBinary and settlement helpers cover happy, download, outPath, and failure paths', async (t) => {
  const dir = makeTempDir(t, 'agy-media-settle-')
  const outDir = join(dir, 'out')
  const jobStore = new MediaJobStore(dir)
  const creds = { keyId: 'gkey-1', apiKey: 'AIza-secret' }
  const successes: MediaCapability[] = []
  const fakeClient = {
    downloadMediaUri: async (_c: unknown, uri: string) => {
      if (uri.includes('video')) return { data: VALID_MP4, mime: 'video/mp4' }
      return { data: VALID_MP3, mime: 'audio/mpeg' }
    },
  } as unknown as GeminiApiMediaClient
  const ctx = {
    client: fakeClient,
    jobStore,
    outputDir: outDir,
    onCapabilitySuccess: (_k: string, cap: MediaCapability) => { successes.push(cap) },
  }

  // Invalid binary fails verification
  const badSave = await persistAndVerifyBinary({
    outputDir: outDir, capability: 'image', data: Buffer.from('not-a-png'), mime: 'image/png',
  })
  assert.equal(badSave.ok, false)

  // Valid PNG with outPath copy returns sourcePath + dimensions
  const copyTarget = join(dir, 'copied', 'pic.png')
  const okSave = await persistAndVerifyBinary({
    outputDir: outDir, capability: 'image', data: VALID_PNG, mime: 'image/png', name: 'hero', outPath: copyTarget,
  })
  assert.equal(okSave.ok, true)
  if (okSave.ok) {
    assert.equal(okSave.width, 1)
    assert.equal(okSave.height, 1)
    assert.ok(okSave.sourcePath)
  }

  // Veo settlement: still running, errorMessage, missing data, invalid bytes, URI download success
  const vidJob = jobStore.upsert(makeJob('vid-1', { capability: 'video', params: { name: 'clip' } }))
  assert.equal((await settleVeoApiOperation(ctx, creds, vidJob, { done: false }, 'veo-3', 1000)).status, 'running')
  assert.equal((await settleVeoApiOperation(ctx, creds, vidJob, { done: true, errorMessage: 'safety' }, 'veo-3', 1000)).status, 'failed')
  assert.equal((await settleVeoApiOperation(ctx, creds, vidJob, { done: true }, 'veo-3', 1000)).code, 'ARTIFACT_NOT_FOUND')
  assert.equal((await settleVeoApiOperation(ctx, creds, vidJob, { done: true, videoBytes: Buffer.from('bad') }, 'veo-3', 1000)).code, 'ARTIFACT_INVALID')
  const vidOk = await settleVeoApiOperation(ctx, creds, vidJob, { done: true, videoUri: 'https://api.example/video.mp4' }, 'veo-3', 1000)
  assert.equal(vidOk.ok, true)
  assert.equal(vidOk.status, 'completed')
  assert.equal(vidOk.mime, 'video/mp4')

  // Interaction settlement: in_progress, cancelled, failed, deep_research empty/ok, music missing/invalid/uri-ok
  const resJob = jobStore.upsert(makeJob('res-1', { capability: 'deep_research', remoteInteractionId: 'int-r1' }))
  assert.equal((await settleApiInteraction(ctx, creds, resJob, { id: 'int-r1', status: 'in_progress' }, 'agent', 1000)).status, 'running')
  assert.equal((await settleApiInteraction(ctx, creds, resJob, { id: 'int-r1', status: 'cancelled' }, 'agent', 1000)).code, 'ABORTED')
  assert.equal((await settleApiInteraction(ctx, creds, resJob, { id: 'int-r1', status: 'failed', errorMessage: 'boom' }, 'agent', 1000)).error, 'boom')
  assert.equal((await settleApiInteraction(ctx, creds, resJob, { id: 'int-r1', status: 'completed', text: '   ' }, 'agent', 1000)).code, 'ARTIFACT_NOT_FOUND')
  const resOk = await settleApiInteraction(ctx, creds, resJob, { id: 'int-r1', status: 'completed', text: '# Findings' }, 'agent', 1000)
  assert.equal(resOk.ok, true)
  assert.equal(resOk.reportText, '# Findings')

  const musJob = jobStore.upsert(makeJob('mus-1', { capability: 'music', remoteInteractionId: 'int-m1' }))
  assert.equal((await settleApiInteraction(ctx, creds, musJob, { id: 'int-m1', status: 'completed' }, 'lyria', 1000)).code, 'ARTIFACT_NOT_FOUND')
  assert.equal((await settleApiInteraction(ctx, creds, musJob, { id: 'int-m1', status: 'completed', media: { data: Buffer.from('junk'), mime: 'audio/mpeg' } }, 'lyria', 1000)).code, 'ARTIFACT_INVALID')
  const musOk = await settleApiInteraction(ctx, creds, musJob, { id: 'int-m1', status: 'completed', mediaUri: 'https://api.example/track.mp3' }, 'lyria', 1000)
  assert.equal(musOk.ok, true)
  assert.equal(musOk.status, 'completed')
  assert.deepEqual(successes, ['video', 'deep_research', 'music'])

  // mediaJobRecordToResult preserves optional fields
  const mapped = mediaJobRecordToResult({
    ...vidJob, status: 'failed', errorCode: 'QUOTA_EXHAUSTED', error: '429', completedAt: 2500,
  })
  assert.equal(mapped.ok, false)
  assert.equal(mapped.code, 'QUOTA_EXHAUSTED')
  assert.equal(mapped.durationMs, 1500)
})

test('GeminiApiMediaBackend executes image/tts/video/music/deep_research, polling, errors, and pollStoredJob', async (t) => {
  const dir = makeTempDir(t, 'agy-media-backend-')
  const jobStore = new MediaJobStore(dir)
  const keys = [makeKey({ id: 'gkey-1', baseUrl: 'https://custom.api', proxyUrl: 'http://127.0.0.1:7890' })]
  const keyPool = makeKeyPool(keys)
  let veoPolls = 0
  let interPolls = 0
  let imageMode: 'ok' | 'bad-bytes' | 'api-err' | 'abort-err' | 'generic-err' = 'ok'

  const fakeClient = {
    generateImage: async () => {
      if (imageMode === 'bad-bytes') return { data: Buffer.from('corrupt'), mime: 'image/png' }
      if (imageMode === 'api-err') throw new GeminiApiMediaError('QUOTA_EXHAUSTED', 'slow down', { status: 429, retryAfterMs: 5000 })
      if (imageMode === 'abort-err') throw new GeminiApiMediaError('ABORTED', 'cancelled')
      if (imageMode === 'generic-err') throw new Error('socket hangup')
      return { data: VALID_PNG, mime: 'image/png' }
    },
    generateSpeech: async () => ({ data: VALID_WAV, mime: 'audio/wav' }),
    startVideoGeneration: async () => ({ name: 'operations/veo-1', done: false }),
    pollVideoOperation: async () => {
      veoPolls++
      return veoPolls >= 1 ? { name: 'operations/veo-1', done: true, videoBytes: VALID_MP4, videoMime: 'video/mp4' } : { name: 'operations/veo-1', done: false }
    },
    startMusicGeneration: async () => ({ id: 'int-mus-1', status: 'completed' as const, media: { data: VALID_MP3, mime: 'audio/mpeg' } }),
    startDeepResearch: async () => ({ id: 'int-res-1', status: 'in_progress' as const }),
    pollInteraction: async (_c: unknown, id: string) => {
      interPolls++
      if (id === 'int-res-1' && interPolls >= 1) return { id, status: 'completed' as const, text: '# Deep Answer' }
      return { id, status: 'in_progress' as const }
    },
    downloadMediaUri: async () => ({ data: VALID_MP4, mime: 'video/mp4' }),
  } as unknown as GeminiApiMediaClient

  const backend = new GeminiApiMediaBackend({
    client: fakeClient,
    keyPool,
    jobStore,
    getConfig: () => defaultConfig(),
    resolveOutputDir: () => join(dir, 'artifacts'),
    pollIntervalMs: 500,
  })

  assert.equal(backend.isAvailable('image'), true)
  assert.deepEqual(backend.listCandidates('image', new Set()), [{ id: 'gkey-1', alias: 'Key 1' }])
  assert.deepEqual(backend.listCandidates('image', new Set(['gkey-1'])), [])
  backend.recordSuccess({ id: 'gkey-1', alias: 'Key 1' }, 'image')
  backend.recordFailure({ id: 'gkey-1', alias: 'Key 1' }, 'video', { durationMs: 1000, reason: '429', unsupported: false })
  assert.equal(keyPool.successes.length, 1)
  assert.equal(keyPool.failures.length, 1)

  // Missing candidate key -> NO_ACCOUNT
  const missing = await backend.execute('image', { kind: 'media', req: { capability: 'image', prompt: 'hi' } }, { id: 'missing', alias: 'X' })
  assert.equal(missing.result.code, 'NO_ACCOUNT')

  // Image happy + error mappings
  const imgOk = await backend.execute('image', { kind: 'media', req: { capability: 'image', prompt: 'cat', aspectRatio: '1:1' } }, { id: 'gkey-1', alias: 'Key 1' })
  assert.equal(imgOk.result.ok, true)
  imageMode = 'bad-bytes'
  assert.equal((await backend.execute('image', { kind: 'media', req: { capability: 'image', prompt: 'cat' } }, { id: 'gkey-1', alias: 'Key 1' })).result.code, 'ARTIFACT_INVALID')
  imageMode = 'api-err'
  const apiErr = await backend.execute('image', { kind: 'media', req: { capability: 'image', prompt: 'cat' } }, { id: 'gkey-1', alias: 'Key 1' })
  assert.equal(apiErr.result.code, 'QUOTA_EXHAUSTED')
  assert.equal(apiErr.retryAfterMs, 5000)
  imageMode = 'abort-err'
  assert.equal((await backend.execute('image', { kind: 'media', req: { capability: 'image', prompt: 'cat' } }, { id: 'gkey-1', alias: 'Key 1' })).result.status, 'cancelled')
  imageMode = 'generic-err'
  assert.equal((await backend.execute('image', { kind: 'media', req: { capability: 'image', prompt: 'cat' } }, { id: 'gkey-1', alias: 'Key 1' })).result.code, 'EXECUTION_FAILED')

  // TTS happy
  const ttsOk = await backend.execute('tts', { kind: 'media', req: { capability: 'tts', prompt: 'hello world', voice: 'Kore', style: 'calm' } }, { id: 'gkey-1', alias: 'Key 1' })
  assert.equal(ttsOk.result.ok, true)
  assert.equal(ttsOk.result.mime, 'audio/wav')

  // Music immediate completion
  const musOk = await backend.execute('music', { kind: 'media', req: { capability: 'music', prompt: 'lofi', genre: 'lofi', vocals: false, format: 'mp3' } }, { id: 'gkey-1', alias: 'Key 1' })
  assert.equal(musOk.result.ok, true)

  // Video async (syncWaitMs: 0 returns running job), then pollStoredJob completes it
  const vidRunning = await backend.execute('video', { kind: 'media', req: { capability: 'video', prompt: 'waves', syncWaitMs: 0 } }, { id: 'gkey-1', alias: 'Key 1' })
  assert.equal(vidRunning.result.status, 'running')
  assert.ok(vidRunning.result.jobId)
  const vidPolled = await backend.pollStoredJob(vidRunning.result.jobId!)
  assert.equal(vidPolled?.status, 'completed')
  // Polling already-completed job returns cached record without remote poll
  const prevPolls = veoPolls
  assert.equal((await backend.pollStoredJob(vidRunning.result.jobId!))?.status, 'completed')
  assert.equal(veoPolls, prevPolls)

  // Deep Research async -> pollStoredJob completes it
  const resRunning = await backend.execute('deep_research', { kind: 'research', req: { query: 'quantum', syncWaitMs: 0 } }, { id: 'gkey-1', alias: 'Key 1' })
  assert.equal(resRunning.result.status, 'running')
  const resPolled = await backend.pollStoredJob(resRunning.result.jobId!)
  assert.equal(resPolled?.status, 'completed')
  assert.equal(resPolled?.reportText, '# Deep Answer')

  // pollStoredJob on unknown / non-matching backend / job with missing key
  assert.equal(await backend.pollStoredJob('unknown-id'), null)
  const orphan = jobStore.upsert(makeJob('orphan-1', { accountId: 'deleted-key', remoteOperationName: 'operations/x' }))
  const orphanRes = await backend.pollStoredJob(orphan.id)
  assert.equal(orphanRes?.status, 'failed')
  assert.equal(orphanRes?.code, 'AUTH_ERROR')
  const noRemote = jobStore.upsert(makeJob('no-remote', { accountId: 'gkey-1' }))
  assert.equal((await backend.pollStoredJob(noRemote.id))?.status, 'running')

  // Abort during sync wait returns immediately without waiting the full poll interval
  const ac = new AbortController()
  setTimeout(() => ac.abort(), 30)
  const abortedWait = await backend.execute('video', { kind: 'media', req: { capability: 'video', prompt: 'abort-me', syncWaitMs: 5000 } }, { id: 'gkey-1', alias: 'Key 1' }, ac.signal)
  assert.equal(abortedWait.result.status, 'running')
})
