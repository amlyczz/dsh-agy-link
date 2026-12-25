// High-level MediaCapabilityService orchestrating image overflow, video (Veo),
// music (Lyria), TTS, and Deep Research across Gemini App (subscription) and
// Gemini Developer API Key pools with durable job tracking and Cost-Gate safety.

import { existsSync } from 'node:fs'
import { isAbsolute, join, resolve as resolvePath } from 'node:path'
import {
  MEDIA_CAPABILITIES,
  type MediaArtifactResult,
  type MediaBackendId,
  type MediaCapability,
  type MediaGenerationRequest,
  type MediaJobRecord,
  type ResearchRequest,
} from '../../common/media-capability-types.ts'
import type { PluginConfig } from '../../common/types.ts'
import { resolveBackendWaterfall } from '../../domain/media/cost-policy.ts'
import { normalizeAspectRatio } from '../image/prompt.ts'
import { SUPPORTED_ASPECT_RATIOS, type ImageRequest, type ImageResult } from '../image/types.ts'
import type { GeminiApiMediaBackend, UnifiedMediaOrResearchReq } from './gemini-api-backend.ts'
import type { GeminiAppMediaBackend } from './gemini-app-backend.ts'
import type { MediaJobStore } from './job-store.ts'
import { runWithMediaWaterfall, type MediaBackendAdapter } from './orchestrator.ts'

export interface MediaCapabilityServiceDeps {
  readonly getConfig: () => PluginConfig
  readonly jobStore: MediaJobStore
  readonly apiBackend?: GeminiApiMediaBackend
  readonly appBackend?: GeminiAppMediaBackend
  readonly log?: (msg: string, level?: 'info' | 'warn') => void
}

function validatePathList(rawPaths: readonly string[] | undefined, label: string): { ok: true; paths: string[] } | { ok: false; error: string } {
  const resolved: string[] = []
  for (const raw of rawPaths ?? []) {
    const clean = raw.trim()
    if (!clean) continue
    const abs = isAbsolute(clean) ? clean : resolvePath(clean)
    if (!existsSync(abs)) return { ok: false, error: `${label} not found: ${raw}` }
    resolved.push(abs)
  }
  return { ok: true, paths: resolved }
}

export class MediaCapabilityService {
  private readonly deps: MediaCapabilityServiceDeps
  private readonly backends = new Map<MediaBackendId, MediaBackendAdapter<UnifiedMediaOrResearchReq>>()

  constructor(deps: MediaCapabilityServiceDeps) {
    this.deps = deps
    if (deps.appBackend) this.backends.set('gemini_app', deps.appBackend)
    if (deps.apiBackend) this.backends.set('gemini_api_key', deps.apiBackend)
  }

  /** True when at least one backend is configured & runnable for `capability` (ignoring Cost Gate so explicit backend calls stay reachable). */
  hasAnyBackendFor(capability: MediaCapability): boolean {
    for (const adapter of this.backends.values()) {
      if (adapter.supportedCapabilities.includes(capability) && adapter.isAvailable(capability)) {
        return true
      }
    }
    return false
  }

  /** True when at least one Cost-Gate-authorized backend can serve `capability` in default `auto` mode. */
  hasAuthorizedBackendFor(capability: MediaCapability): boolean {
    const cfg = this.deps.getConfig()
    const available = new Set<MediaBackendId>()
    for (const [id, adapter] of this.backends) {
      if (adapter.supportedCapabilities.includes(capability) && adapter.isAvailable(capability)) {
        available.add(id)
      }
    }
    const plan = resolveBackendWaterfall({
      capability,
      authMode: cfg.authMode,
      paidMediaFallback: cfg.paidMediaFallback,
      configuredOrder: cfg.mediaBackendOrder,
      availableBackends: available,
    })
    return plan.permitted.length > 0
  }

  availableCapabilities(): readonly MediaCapability[] {
    return MEDIA_CAPABILITIES.filter((cap) => this.hasAnyBackendFor(cap))
  }

  authorizedCapabilities(): readonly MediaCapability[] {
    return MEDIA_CAPABILITIES.filter((cap) => this.hasAuthorizedBackendFor(cap))
  }

  async generateMedia(req: MediaGenerationRequest, signal?: AbortSignal): Promise<MediaArtifactResult> {
    const prompt = req.prompt.trim()
    if (prompt === '') {
      return { ok: false, capability: req.capability, status: 'failed', durationMs: 0, attempts: 0, code: 'EMPTY_PROMPT', error: 'prompt is required' }
    }
    let aspectRatio = req.aspectRatio?.trim() || undefined
    if (aspectRatio && req.capability === 'image') {
      const norm = normalizeAspectRatio(aspectRatio)
      if (!norm) {
        return {
          ok: false,
          capability: req.capability,
          status: 'failed',
          durationMs: 0,
          attempts: 0,
          code: 'BAD_PARAMS',
          error: `unsupported aspect ratio "${aspectRatio}"; supported: ${SUPPORTED_ASPECT_RATIOS.join(', ')}`,
        }
      }
      aspectRatio = norm
    } else if (aspectRatio && req.capability === 'video') {
      const clean = aspectRatio.replace(/[x/]/gi, ':')
      if (clean !== '16:9' && clean !== '9:16') {
        return { ok: false, capability: 'video', status: 'failed', durationMs: 0, attempts: 0, code: 'BAD_PARAMS', error: `unsupported video aspect ratio "${aspectRatio}"; supported: 16:9, 9:16` }
      }
      aspectRatio = clean
    }

    const imgCheck = validatePathList(req.imagePaths, 'reference image')
    if (!imgCheck.ok) {
      return { ok: false, capability: req.capability, status: 'failed', durationMs: 0, attempts: 0, code: 'BAD_PARAMS', error: imgCheck.error }
    }
    const audCheck = validatePathList(req.audioPaths, 'reference audio')
    if (!audCheck.ok) {
      return { ok: false, capability: req.capability, status: 'failed', durationMs: 0, attempts: 0, code: 'BAD_PARAMS', error: audCheck.error }
    }

    const cfg = this.deps.getConfig()
    const cleanReq: MediaGenerationRequest = {
      ...req,
      prompt,
      ...(aspectRatio ? { aspectRatio } : {}),
      ...(imgCheck.paths.length > 0 ? { imagePaths: imgCheck.paths } : {}),
      ...(audCheck.paths.length > 0 ? { audioPaths: audCheck.paths } : {}),
    }

    return runWithMediaWaterfall<UnifiedMediaOrResearchReq>({
      capability: req.capability,
      request: { kind: 'media', req: cleanReq },
      authMode: cfg.authMode,
      paidMediaFallback: cfg.paidMediaFallback,
      backendOrder: cfg.mediaBackendOrder,
      ...(req.backend ? { explicitBackend: req.backend } : {}),
      backends: this.backends,
      ...(signal ? { signal } : {}),
      ...(this.deps.log ? { log: this.deps.log } : {}),
    })
  }

  async startResearch(req: ResearchRequest, signal?: AbortSignal): Promise<MediaArtifactResult> {
    const query = req.query.trim()
    if (query === '') {
      return { ok: false, capability: 'deep_research', status: 'failed', durationMs: 0, attempts: 0, code: 'EMPTY_PROMPT', error: 'query is required' }
    }
    const cfg = this.deps.getConfig()
    return runWithMediaWaterfall<UnifiedMediaOrResearchReq>({
      capability: 'deep_research',
      request: { kind: 'research', req: { ...req, query } },
      authMode: cfg.authMode,
      paidMediaFallback: cfg.paidMediaFallback,
      backendOrder: cfg.mediaBackendOrder,
      ...(req.backend ? { explicitBackend: req.backend } : {}),
      backends: this.backends,
      ...(signal ? { signal } : {}),
      ...(this.deps.log ? { log: this.deps.log } : {}),
    })
  }

  async getJobStatus(jobId: string, signal?: AbortSignal): Promise<MediaArtifactResult> {
    const id = jobId.trim()
    const job = this.deps.jobStore.get(id)
    if (!job) {
      return { ok: false, capability: 'video', status: 'failed', jobId: id, durationMs: 0, attempts: 0, code: 'BAD_PARAMS', error: `Unknown media/research job id: ${id}` }
    }
    if (job.backend === 'gemini_api_key' && (job.status === 'running' || job.status === 'queued') && this.deps.apiBackend) {
      const refreshed = await this.deps.apiBackend.pollStoredJob(id, signal)
      if (refreshed) return refreshed
    }
    return this.recordToResult(job)
  }

  cancelJob(jobId: string): MediaArtifactResult {
    const id = jobId.trim()
    const job = this.deps.jobStore.get(id)
    if (!job) {
      return { ok: false, capability: 'video', status: 'failed', jobId: id, durationMs: 0, attempts: 0, code: 'BAD_PARAMS', error: `Unknown media/research job id: ${id}` }
    }
    if (job.backend === 'gemini_app' && this.deps.appBackend) {
      this.deps.appBackend.cancelJob(id)
    }
    const patched = this.deps.jobStore.patch(id, {
      status: 'cancelled',
      errorCode: 'ABORTED',
      error: 'Cancelled by user',
      completedAt: Date.now(),
    }) ?? job
    return this.recordToResult(patched)
  }

  listJobs(limit = 20): readonly MediaJobRecord[] {
    return this.deps.jobStore.list(limit)
  }

  /**
   * Overflow bridge for `ImageService`: runs image generation via `gemini_app`
   * (Tier S subscription) and Cost-Gated `gemini_api_key`, mapping back to `ImageResult`.
   */
  async generateImageFallback(req: ImageRequest, signal?: AbortSignal): Promise<ImageResult | null> {
    const requestedBackend = req.backend === 'agy_oauth' ? undefined : req.backend
    if (!this.hasAnyBackendFor('image')) return null
    const res = await this.generateMedia(
      {
        capability: 'image',
        prompt: req.prompt,
        ...(req.name ? { name: req.name } : {}),
        ...(req.aspectRatio ? { aspectRatio: req.aspectRatio } : {}),
        ...(req.imagePaths ? { imagePaths: req.imagePaths } : {}),
        ...(req.outPath ? { outPath: req.outPath } : {}),
        ...(req.model ? { model: req.model } : {}),
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
        ...(req.maxBytes !== undefined ? { maxBytes: req.maxBytes } : {}),
        ...(requestedBackend ? { backend: requestedBackend } : {}),
        wait: true,
      },
      signal,
    )
    if (!res.ok) {
      const code = res.code === 'BAD_PARAMS'
        ? 'BAD_PARAMS'
        : res.code === 'REGION_UNSUPPORTED'
          ? 'IMAGE_REGION_UNSUPPORTED'
          : res.code === 'ARTIFACT_INVALID'
            ? 'IMAGE_INVALID'
            : res.code === 'ARTIFACT_NOT_FOUND'
              ? 'IMAGE_NOT_FOUND'
              : res.code === 'TIMEOUT'
                ? 'TIMEOUT'
                : res.code === 'ABORTED'
                  ? 'ABORTED'
                  : res.code === 'AUTH_ERROR'
                    ? 'AGY_AUTH'
                    : 'NO_ACCOUNT'
      return {
        ok: false,
        path: '',
        mime: '',
        width: 0,
        height: 0,
        aspectRatio: req.aspectRatio ?? '',
        bytes: 0,
        name: req.name ?? '',
        prompt: req.prompt,
        model: res.model ?? res.backend ?? 'media-fallback',
        effort: '',
        durationMs: res.durationMs,
        attempts: res.attempts,
        code,
        error: res.error ?? 'Image fallback generation failed',
      }
    }
    return {
      ok: true,
      path: res.path ?? '',
      ...(res.sourcePath ? { sourcePath: res.sourcePath } : {}),
      uri: res.path ? `file://${res.path}` : '',
      mime: res.mime ?? 'image/png',
      width: res.width ?? 0,
      height: res.height ?? 0,
      aspectRatio: res.aspectRatio ?? req.aspectRatio ?? '',
      bytes: res.bytes ?? 0,
      name: req.name ?? '',
      prompt: req.prompt,
      model: res.model ?? res.backend ?? 'media-fallback',
      effort: '',
      durationMs: res.durationMs,
      attempts: res.attempts,
      ...(res.accountId ? { accountId: `${res.backend ?? 'media'}:${res.accountId}` } : {}),
    }
  }

  private recordToResult(job: MediaJobRecord): MediaArtifactResult {
    return {
      ok: job.status === 'completed' || job.status === 'running' || job.status === 'queued',
      capability: job.capability,
      status: job.status,
      jobId: job.id,
      backend: job.backend,
      ...(job.accountId ? { accountId: job.accountId } : {}),
      ...(job.artifactPath ? { path: job.artifactPath } : {}),
      ...(job.audioPath ? { audioPath: job.audioPath } : {}),
      ...(job.mime ? { mime: job.mime } : {}),
      ...(job.bytes !== undefined ? { bytes: job.bytes } : {}),
      ...(job.width !== undefined ? { width: job.width } : {}),
      ...(job.height !== undefined ? { height: job.height } : {}),
      ...(job.remoteInteractionId ? { interactionId: job.remoteInteractionId } : {}),
      ...(job.reportText ? { reportText: job.reportText } : {}),
      ...(job.errorCode ? { code: job.errorCode } : {}),
      ...(job.error ? { error: job.error } : {}),
      durationMs: Math.max(0, (job.completedAt ?? Date.now()) - job.createdAt),
      attempts: 1,
    }
  }
}

export function resolveDefaultMediaOutputDir(cfg: PluginConfig, baseMediaDir: string): string {
  return cfg.mediaOutputDir.trim() || join(baseMediaDir, 'generated')
}
