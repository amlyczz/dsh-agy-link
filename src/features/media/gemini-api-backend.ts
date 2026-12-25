// Gemini Developer API (`v1beta`) media & Deep Research backend adapter.
// Supports image, video (Veo :predictLongRunning), music (Lyria Interactions),
// deep_research (Interactions), and tts (generateContent AUDIO -> WAV).
// Pure features layer: depends on host key pool ONLY via `GeminiKeyPoolPort`.

import { randomUUID } from 'node:crypto'
import type {
  MediaArtifactResult,
  MediaCapability,
  MediaGenerationRequest,
  MediaJobRecord,
  ResearchRequest,
} from '../../common/media-capability-types.ts'
import type { PluginConfig } from '../../common/types.ts'
import type { StoredGeminiKey } from '../../domain/keys/selection.ts'
import {
  GeminiApiMediaClient,
  GeminiApiMediaError,
  type GeminiApiRequestCredentials,
} from '../../runtime/gemini-api/media-client.ts'
import {
  mediaJobRecordToResult,
  persistAndVerifyBinary,
  settleApiInteraction,
  settleVeoApiOperation,
  type SettlementContext,
} from './gemini-api-settlement.ts'
import type { MediaJobStore } from './job-store.ts'
import type { MediaAttemptOutcome, MediaBackendAdapter, MediaCandidate } from './orchestrator.ts'

export interface GeminiKeyPoolPort {
  hasEnabledKey(): boolean
  getKey(id: string): StoredGeminiKey | undefined
  selectKeyForCapability(capability: MediaCapability, now?: number, avoidIds?: readonly string[]): StoredGeminiKey | undefined
  recordCapabilityCooldown(keyId: string, capability: MediaCapability, durationMs: number, reason: string, unsupported?: boolean): void
  recordCapabilitySuccess(keyId: string, capability: MediaCapability): void
}

export type UnifiedMediaOrResearchReq =
  | { readonly kind: 'media'; readonly req: MediaGenerationRequest }
  | { readonly kind: 'research'; readonly req: ResearchRequest }

export interface GeminiApiMediaBackendDeps {
  readonly client: GeminiApiMediaClient
  readonly keyPool: GeminiKeyPoolPort
  readonly jobStore: MediaJobStore
  readonly getConfig: () => PluginConfig
  readonly resolveOutputDir: () => string
  readonly resolveGlobalProxy?: () => string | undefined
  readonly pollIntervalMs?: number
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export class GeminiApiMediaBackend implements MediaBackendAdapter<UnifiedMediaOrResearchReq> {
  readonly id = 'gemini_api_key' as const
  readonly supportedCapabilities: readonly MediaCapability[] = ['image', 'video', 'music', 'tts', 'deep_research']
  private readonly deps: GeminiApiMediaBackendDeps

  constructor(deps: GeminiApiMediaBackendDeps) {
    this.deps = deps
  }

  isAvailable(capability: MediaCapability): boolean {
    if (!this.deps.keyPool.hasEnabledKey()) return false
    return this.deps.keyPool.selectKeyForCapability(capability) !== undefined
  }

  listCandidates(capability: MediaCapability, avoidIds: ReadonlySet<string>): readonly MediaCandidate[] {
    const picked = this.deps.keyPool.selectKeyForCapability(capability, Date.now(), [...avoidIds])
    return picked ? [{ id: picked.id, alias: picked.alias }] : []
  }

  recordSuccess(candidate: MediaCandidate, capability: MediaCapability): void {
    this.deps.keyPool.recordCapabilitySuccess(candidate.id, capability)
  }

  recordFailure(
    candidate: MediaCandidate,
    capability: MediaCapability,
    opts: { readonly durationMs: number; readonly reason: string; readonly unsupported: boolean },
  ): void {
    this.deps.keyPool.recordCapabilityCooldown(candidate.id, capability, opts.durationMs, opts.reason, opts.unsupported)
  }

  private settlementCtx(): SettlementContext {
    return {
      client: this.deps.client,
      jobStore: this.deps.jobStore,
      outputDir: this.deps.resolveOutputDir(),
      onCapabilitySuccess: (keyId, cap) => this.deps.keyPool.recordCapabilitySuccess(keyId, cap),
    }
  }

  private credsForKey(keyId: string): GeminiApiRequestCredentials | null {
    const key = this.deps.keyPool.getKey(keyId)
    if (!key || !key.enabled || !key.apiKey.trim()) return null
    const cfg = this.deps.getConfig()
    const baseUrl = (key.baseUrl ?? '').trim() || cfg.geminiBaseUrl.trim()
    const proxyUrl = (key.proxyUrl ?? '').trim() || (this.deps.resolveGlobalProxy?.() ?? '').trim()
    return {
      keyId: key.id,
      apiKey: key.apiKey,
      ...(baseUrl ? { baseUrl } : {}),
      ...(proxyUrl ? { proxyUrl } : {}),
    }
  }

  async execute(
    capability: MediaCapability,
    wrapped: UnifiedMediaOrResearchReq,
    candidate: MediaCandidate,
    signal?: AbortSignal,
  ): Promise<MediaAttemptOutcome> {
    const startedAt = Date.now()
    const creds = this.credsForKey(candidate.id)
    if (!creds) {
      return {
        result: {
          ok: false, capability, status: 'failed', backend: this.id, accountId: candidate.id,
          durationMs: 0, attempts: 1, code: 'NO_ACCOUNT', error: `Gemini API key unavailable: ${candidate.id}`,
        },
      }
    }
    try {
      if (wrapped.kind === 'research') {
        return { result: await this.runResearch(creds, wrapped.req, startedAt, signal) }
      }
      const req = wrapped.req
      if (capability === 'image') return { result: await this.runImage(creds, req, startedAt, signal) }
      if (capability === 'tts') return { result: await this.runTts(creds, req, startedAt, signal) }
      if (capability === 'video') return { result: await this.runVideo(creds, req, startedAt, signal) }
      return { result: await this.runMusic(creds, req, startedAt, signal) }
    } catch (err) {
      if (err instanceof GeminiApiMediaError) {
        return {
          result: {
            ok: false, capability, status: err.code === 'ABORTED' ? 'cancelled' : 'failed',
            backend: this.id, accountId: candidate.id, durationMs: Date.now() - startedAt,
            attempts: 1, code: err.code, error: err.message,
          },
          ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
        }
      }
      return {
        result: {
          ok: false, capability, status: 'failed', backend: this.id, accountId: candidate.id,
          durationMs: Date.now() - startedAt, attempts: 1, code: 'EXECUTION_FAILED',
          error: err instanceof Error ? err.message : String(err),
        },
      }
    }
  }

  private async runImage(
    creds: GeminiApiRequestCredentials,
    req: MediaGenerationRequest,
    startedAt: number,
    signal?: AbortSignal,
  ): Promise<MediaArtifactResult> {
    const model = req.model?.trim() || this.deps.getConfig().geminiApiImageModel
    const media = await this.deps.client.generateImage(creds, {
      model, prompt: req.prompt,
      ...(req.aspectRatio ? { aspectRatio: req.aspectRatio } : {}),
      ...(req.imagePaths ? { imagePaths: req.imagePaths } : {}),
      ...(req.timeoutMs ? { timeoutMs: req.timeoutMs } : {}),
      ...(signal ? { signal } : {}),
    })
    const saved = await persistAndVerifyBinary({
      outputDir: this.deps.resolveOutputDir(),
      capability: 'image', data: media.data, mime: media.mime,
      ...(req.name ? { name: req.name } : {}),
      ...(req.outPath ? { outPath: req.outPath } : {}),
      ...(req.aspectRatio ? { aspectRatio: req.aspectRatio } : {}),
      ...(req.maxBytes !== undefined ? { maxBytes: req.maxBytes } : {}),
    })
    if (!saved.ok) {
      return { ok: false, capability: 'image', status: 'failed', backend: this.id, accountId: creds.keyId, model, durationMs: Date.now() - startedAt, attempts: 1, code: saved.code, error: saved.error }
    }
    return {
      ok: true, capability: 'image', status: 'completed', backend: this.id, accountId: creds.keyId, model,
      path: saved.path, ...(saved.sourcePath ? { sourcePath: saved.sourcePath } : {}),
      mime: saved.mime, bytes: saved.bytes,
      ...(saved.width !== undefined ? { width: saved.width } : {}),
      ...(saved.height !== undefined ? { height: saved.height } : {}),
      ...(req.aspectRatio ? { aspectRatio: req.aspectRatio } : {}),
      durationMs: Date.now() - startedAt, attempts: 1,
    }
  }

  private async runTts(
    creds: GeminiApiRequestCredentials,
    req: MediaGenerationRequest,
    startedAt: number,
    signal?: AbortSignal,
  ): Promise<MediaArtifactResult> {
    const model = req.model?.trim() || this.deps.getConfig().geminiApiTtsModel
    const media = await this.deps.client.generateSpeech(creds, {
      model, text: req.prompt,
      ...(req.voice ? { voice: req.voice } : {}),
      ...(req.style ? { style: req.style } : {}),
      ...(req.timeoutMs ? { timeoutMs: req.timeoutMs } : {}),
      ...(signal ? { signal } : {}),
    })
    const saved = await persistAndVerifyBinary({
      outputDir: this.deps.resolveOutputDir(),
      capability: 'tts', data: media.data, mime: media.mime,
      ...(req.name ? { name: req.name } : {}),
      ...(req.outPath ? { outPath: req.outPath } : {}),
      ...(req.maxBytes !== undefined ? { maxBytes: req.maxBytes } : {}),
    })
    if (!saved.ok) {
      return { ok: false, capability: 'tts', status: 'failed', backend: this.id, accountId: creds.keyId, model, durationMs: Date.now() - startedAt, attempts: 1, code: saved.code, error: saved.error }
    }
    return {
      ok: true, capability: 'tts', status: 'completed', backend: this.id, accountId: creds.keyId, model,
      path: saved.path, ...(saved.sourcePath ? { sourcePath: saved.sourcePath } : {}),
      mime: saved.mime, bytes: saved.bytes, durationMs: Date.now() - startedAt, attempts: 1,
    }
  }

  private async runVideo(
    creds: GeminiApiRequestCredentials,
    req: MediaGenerationRequest,
    startedAt: number,
    signal?: AbortSignal,
  ): Promise<MediaArtifactResult> {
    const cfg = this.deps.getConfig()
    const model = req.model?.trim() || cfg.geminiApiVideoModel
    const op = await this.deps.client.startVideoGeneration(creds, {
      model, prompt: req.prompt,
      ...(req.aspectRatio ? { aspectRatio: req.aspectRatio } : {}),
      ...(req.durationSeconds ? { durationSeconds: req.durationSeconds } : {}),
      ...(req.imagePaths?.[0] ? { imagePath: req.imagePaths[0] } : {}),
      ...(signal ? { signal } : {}),
    })
    const now = Date.now()
    const job = this.deps.jobStore.upsert({
      id: `job_vid_${randomUUID().slice(0, 10)}`,
      capability: 'video', status: 'running', backend: this.id, accountId: creds.keyId,
      ...(op.name ? { remoteOperationName: op.name } : {}),
      prompt: req.prompt,
      params: { model, ...(req.name ? { name: req.name } : {}), ...(req.outPath ? { outPath: req.outPath } : {}) },
      createdAt: now, updatedAt: now,
    })
    if (op.done) return settleVeoApiOperation(this.settlementCtx(), creds, job, op, model, startedAt, signal)
    return this.waitOrReturnRunningJob(job, req.wait === true ? (req.timeoutMs ?? cfg.mediaJobTimeoutMs) : (req.syncWaitMs ?? cfg.mediaSyncWaitMs), startedAt, signal)
  }

  private async runMusic(
    creds: GeminiApiRequestCredentials,
    req: MediaGenerationRequest,
    startedAt: number,
    signal?: AbortSignal,
  ): Promise<MediaArtifactResult> {
    const cfg = this.deps.getConfig()
    const model = req.model?.trim() || cfg.geminiApiMusicModel
    const inter = await this.deps.client.startMusicGeneration(creds, {
      model, prompt: req.prompt,
      ...(req.genre ? { genre: req.genre } : {}),
      ...(req.durationSeconds ? { durationSeconds: req.durationSeconds } : {}),
      ...(req.vocals !== undefined ? { vocals: req.vocals } : {}),
      ...(req.format === 'mp3' || req.format === 'wav' ? { format: req.format } : {}),
      ...(req.audioPaths ? { audioPaths: req.audioPaths } : {}),
      ...(req.previousInteractionId ? { previousInteractionId: req.previousInteractionId } : {}),
      ...(signal ? { signal } : {}),
    })
    const now = Date.now()
    const job = this.deps.jobStore.upsert({
      id: `job_mus_${randomUUID().slice(0, 10)}`,
      capability: 'music', status: 'running', backend: this.id, accountId: creds.keyId,
      ...(inter.id ? { remoteInteractionId: inter.id } : {}),
      prompt: req.prompt,
      params: { model, ...(req.name ? { name: req.name } : {}), ...(req.outPath ? { outPath: req.outPath } : {}) },
      createdAt: now, updatedAt: now,
    })
    if (inter.status !== 'in_progress') {
      return settleApiInteraction(this.settlementCtx(), creds, job, inter, model, startedAt, signal)
    }
    return this.waitOrReturnRunningJob(job, req.wait === true ? (req.timeoutMs ?? cfg.mediaJobTimeoutMs) : (req.syncWaitMs ?? cfg.mediaSyncWaitMs), startedAt, signal)
  }

  private async runResearch(
    creds: GeminiApiRequestCredentials,
    req: ResearchRequest,
    startedAt: number,
    signal?: AbortSignal,
  ): Promise<MediaArtifactResult> {
    const cfg = this.deps.getConfig()
    const agent = cfg.geminiApiResearchAgent
    const inter = await this.deps.client.startDeepResearch(creds, { agent, query: req.query, ...(signal ? { signal } : {}) })
    const now = Date.now()
    const job = this.deps.jobStore.upsert({
      id: `job_res_${randomUUID().slice(0, 10)}`,
      capability: 'deep_research', status: 'running', backend: this.id, accountId: creds.keyId,
      ...(inter.id ? { remoteInteractionId: inter.id } : {}),
      prompt: req.query,
      params: { agent, ...(req.outPath ? { outPath: req.outPath } : {}) },
      createdAt: now, updatedAt: now,
    })
    if (inter.status !== 'in_progress') {
      return settleApiInteraction(this.settlementCtx(), creds, job, inter, agent, startedAt, signal)
    }
    return this.waitOrReturnRunningJob(job, req.wait === true ? (req.timeoutMs ?? cfg.mediaJobTimeoutMs) : (req.syncWaitMs ?? cfg.mediaSyncWaitMs), startedAt, signal)
  }

  private async waitOrReturnRunningJob(
    job: MediaJobRecord,
    waitBudgetMs: number,
    startedAt: number,
    signal?: AbortSignal,
  ): Promise<MediaArtifactResult> {
    const pollMs = Math.max(500, this.deps.pollIntervalMs ?? 3_000)
    const deadline = Date.now() + Math.max(0, waitBudgetMs)
    while (Date.now() < deadline && !signal?.aborted) {
      await sleepAbortable(Math.min(pollMs, Math.max(100, deadline - Date.now())), signal)
      if (signal?.aborted) break
      const polled = await this.pollStoredJob(job.id, signal)
      if (!polled || polled.status !== 'running') {
        return polled ?? {
          ok: false, capability: job.capability, status: 'failed', jobId: job.id,
          backend: this.id, durationMs: Date.now() - startedAt, attempts: 1,
          code: 'EXECUTION_FAILED', error: 'Lost track of media job during polling',
        }
      }
    }
    return {
      ok: true, capability: job.capability, status: 'running', jobId: job.id, backend: this.id,
      ...(job.accountId ? { accountId: job.accountId } : {}),
      ...(job.remoteInteractionId ? { interactionId: job.remoteInteractionId } : {}),
      durationMs: Date.now() - startedAt, attempts: 1,
    }
  }

  /** Actively refresh a stored Gemini API LRO or Interaction job (survives restarts). */
  async pollStoredJob(jobId: string, signal?: AbortSignal): Promise<MediaArtifactResult | null> {
    const job = this.deps.jobStore.get(jobId)
    if (!job || job.backend !== this.id) return null
    if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
      return mediaJobRecordToResult(job)
    }
    const creds = job.accountId ? this.credsForKey(job.accountId) : null
    if (!creds) {
      this.deps.jobStore.patch(job.id, { status: 'failed', errorCode: 'AUTH_ERROR', error: 'API key for job is no longer available' })
      return mediaJobRecordToResult(this.deps.jobStore.get(job.id)!)
    }
    const model = typeof job.params?.model === 'string'
      ? job.params.model
      : typeof job.params?.agent === 'string'
        ? job.params.agent
        : undefined
    if (job.capability === 'video' && job.remoteOperationName) {
      const op = await this.deps.client.pollVideoOperation(creds, job.remoteOperationName, signal)
      return settleVeoApiOperation(this.settlementCtx(), creds, job, op, model, job.createdAt, signal)
    }
    if (job.remoteInteractionId) {
      const inter = await this.deps.client.pollInteraction(creds, job.remoteInteractionId, signal)
      return settleApiInteraction(this.settlementCtx(), creds, job, inter, model, job.createdAt, signal)
    }
    return mediaJobRecordToResult(job)
  }
}
