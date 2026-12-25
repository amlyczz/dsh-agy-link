// Settlement & artifact persistence helpers for GeminiApiMediaBackend.
// Split into its own module so every media backend file stays comfortably <= 600 lines.

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  MediaArtifactResult,
  MediaCapability,
  MediaJobRecord,
} from '../../common/media-capability-types.ts'
import type {
  GeminiApiMediaClient,
  GeminiApiRequestCredentials,
} from '../../runtime/gemini-api/media-client.ts'
import {
  copyMediaArtifact,
  extForMediaMime,
  sanitizeArtifactStem,
  verifyMediaArtifact,
} from './artifacts.ts'
import type { MediaJobStore } from './job-store.ts'

export interface BinarySaveInput {
  readonly outputDir: string
  readonly capability: MediaCapability
  readonly data: Buffer
  readonly mime: string
  readonly name?: string
  readonly outPath?: string
  readonly aspectRatio?: string
  readonly maxBytes?: number
}

export type BinarySaveResult =
  | {
      readonly ok: true
      readonly path: string
      readonly sourcePath?: string
      readonly mime: string
      readonly bytes: number
      readonly width?: number
      readonly height?: number
    }
  | { readonly ok: false; readonly code: 'ARTIFACT_INVALID' | 'ARTIFACT_NOT_FOUND'; readonly error: string }

export async function persistAndVerifyBinary(opts: BinarySaveInput): Promise<BinarySaveResult> {
  await mkdir(opts.outputDir, { recursive: true })
  const stem = sanitizeArtifactStem(opts.name, `agy-${opts.capability}`)
  const ext = extForMediaMime(opts.mime, opts.capability === 'video' ? 'mp4' : opts.capability === 'image' ? 'png' : 'wav')
  const rawPath = join(opts.outputDir, `${stem}.${ext}`)
  await writeFile(rawPath, opts.data)
  const verified = await verifyMediaArtifact(rawPath, opts.capability, {
    ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
    ...(opts.aspectRatio !== undefined ? { aspectRatio: opts.aspectRatio } : {}),
  })
  if (!verified.ok) {
    return {
      ok: false,
      code: verified.code === 'ARTIFACT_NOT_FOUND' ? 'ARTIFACT_NOT_FOUND' : 'ARTIFACT_INVALID',
      error: verified.error,
    }
  }
  let finalPath = verified.artifact.path
  let sourcePath: string | undefined
  if (opts.outPath && opts.outPath.trim() !== '') {
    finalPath = await copyMediaArtifact(verified.artifact.path, opts.outPath.trim())
    if (finalPath !== verified.artifact.path) sourcePath = verified.artifact.path
  }
  return {
    ok: true,
    path: finalPath,
    ...(sourcePath ? { sourcePath } : {}),
    mime: verified.artifact.mime,
    bytes: verified.artifact.bytes,
    ...(verified.artifact.width !== undefined ? { width: verified.artifact.width } : {}),
    ...(verified.artifact.height !== undefined ? { height: verified.artifact.height } : {}),
  }
}

export function mediaJobRecordToResult(job: MediaJobRecord): MediaArtifactResult {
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
    ...(job.remoteInteractionId ? { interactionId: job.remoteInteractionId } : {}),
    ...(job.reportText ? { reportText: job.reportText } : {}),
    ...(job.errorCode ? { code: job.errorCode } : {}),
    ...(job.error ? { error: job.error } : {}),
    durationMs: Math.max(0, (job.completedAt ?? Date.now()) - job.createdAt),
    attempts: 1,
  }
}

export interface SettlementContext {
  readonly client: GeminiApiMediaClient
  readonly jobStore: MediaJobStore
  readonly outputDir: string
  readonly onCapabilitySuccess: (keyId: string, capability: MediaCapability) => void
}

export async function settleVeoApiOperation(
  ctx: SettlementContext,
  creds: GeminiApiRequestCredentials,
  job: MediaJobRecord,
  op: { done: boolean; errorMessage?: string; videoUri?: string; videoBytes?: Buffer; videoMime?: string },
  model: string | undefined,
  startedAt: number,
  signal?: AbortSignal,
): Promise<MediaArtifactResult> {
  if (!op.done) return mediaJobRecordToResult(job)
  if (op.errorMessage) {
    ctx.jobStore.patch(job.id, { status: 'failed', errorCode: 'EXECUTION_FAILED', error: op.errorMessage, completedAt: Date.now() })
    return mediaJobRecordToResult(ctx.jobStore.get(job.id)!)
  }
  let data = op.videoBytes
  let mime = op.videoMime ?? 'video/mp4'
  if (!data && op.videoUri) {
    const downloaded = await ctx.client.downloadMediaUri(creds, op.videoUri, signal)
    data = downloaded.data
    mime = downloaded.mime || mime
  }
  if (!data) {
    ctx.jobStore.patch(job.id, { status: 'failed', errorCode: 'ARTIFACT_NOT_FOUND', error: 'Veo operation finished without video data', completedAt: Date.now() })
    return mediaJobRecordToResult(ctx.jobStore.get(job.id)!)
  }
  const saved = await persistAndVerifyBinary({
    outputDir: ctx.outputDir,
    capability: 'video',
    data,
    mime,
    ...(typeof job.params?.name === 'string' ? { name: job.params.name } : {}),
    ...(typeof job.params?.outPath === 'string' ? { outPath: job.params.outPath } : {}),
  })
  if (!saved.ok) {
    ctx.jobStore.patch(job.id, { status: 'failed', errorCode: saved.code, error: saved.error, completedAt: Date.now() })
    return mediaJobRecordToResult(ctx.jobStore.get(job.id)!)
  }
  ctx.onCapabilitySuccess(creds.keyId, 'video')
  const doneJob = ctx.jobStore.patch(job.id, {
    status: 'completed',
    artifactPath: saved.path,
    mime: saved.mime,
    bytes: saved.bytes,
    completedAt: Date.now(),
  })!
  return { ...mediaJobRecordToResult(doneJob), ...(model ? { model } : {}), durationMs: Date.now() - startedAt }
}

export async function settleApiInteraction(
  ctx: SettlementContext,
  creds: GeminiApiRequestCredentials,
  job: MediaJobRecord,
  inter: {
    id: string
    status: 'in_progress' | 'completed' | 'failed' | 'cancelled'
    text?: string
    media?: { data: Buffer; mime: string }
    mediaUri?: string
    mediaMime?: string
    errorMessage?: string
  },
  model: string | undefined,
  startedAt: number,
  signal?: AbortSignal,
): Promise<MediaArtifactResult> {
  if (inter.status === 'in_progress') return mediaJobRecordToResult(job)
  if (inter.status === 'failed' || inter.status === 'cancelled') {
    ctx.jobStore.patch(job.id, {
      status: inter.status,
      errorCode: inter.status === 'cancelled' ? 'ABORTED' : 'EXECUTION_FAILED',
      error: inter.errorMessage ?? `Interaction ${inter.status}`,
      completedAt: Date.now(),
    })
    return mediaJobRecordToResult(ctx.jobStore.get(job.id)!)
  }

  if (job.capability === 'deep_research') {
    const reportText = (inter.text ?? '').trim()
    if (!reportText) {
      ctx.jobStore.patch(job.id, { status: 'failed', errorCode: 'ARTIFACT_NOT_FOUND', error: 'Deep Research finished with empty report', completedAt: Date.now() })
      return mediaJobRecordToResult(ctx.jobStore.get(job.id)!)
    }
    const saved = await persistAndVerifyBinary({
      outputDir: ctx.outputDir,
      capability: 'deep_research',
      data: Buffer.from(reportText + '\n', 'utf8'),
      mime: 'text/markdown',
      ...(typeof job.params?.outPath === 'string' ? { outPath: job.params.outPath } : {}),
    })
    if (!saved.ok) {
      ctx.jobStore.patch(job.id, { status: 'failed', errorCode: saved.code, error: saved.error, completedAt: Date.now() })
      return mediaJobRecordToResult(ctx.jobStore.get(job.id)!)
    }
    ctx.onCapabilitySuccess(creds.keyId, 'deep_research')
    const doneJob = ctx.jobStore.patch(job.id, {
      status: 'completed',
      artifactPath: saved.path,
      mime: saved.mime,
      bytes: saved.bytes,
      reportText,
      completedAt: Date.now(),
    })!
    return { ...mediaJobRecordToResult(doneJob), ...(model ? { model } : {}), durationMs: Date.now() - startedAt }
  }

  let data = inter.media?.data
  let mime = inter.media?.mime ?? inter.mediaMime ?? 'audio/mpeg'
  if (!data && inter.mediaUri) {
    const dl = await ctx.client.downloadMediaUri(creds, inter.mediaUri, signal)
    data = dl.data
    mime = dl.mime || mime
  }
  if (!data) {
    ctx.jobStore.patch(job.id, { status: 'failed', errorCode: 'ARTIFACT_NOT_FOUND', error: 'Music interaction finished without audio output', completedAt: Date.now() })
    return mediaJobRecordToResult(ctx.jobStore.get(job.id)!)
  }
  const saved = await persistAndVerifyBinary({
    outputDir: ctx.outputDir,
    capability: 'music',
    data,
    mime,
    ...(typeof job.params?.name === 'string' ? { name: job.params.name } : {}),
    ...(typeof job.params?.outPath === 'string' ? { outPath: job.params.outPath } : {}),
  })
  if (!saved.ok) {
    ctx.jobStore.patch(job.id, { status: 'failed', errorCode: saved.code, error: saved.error, completedAt: Date.now() })
    return mediaJobRecordToResult(ctx.jobStore.get(job.id)!)
  }
  ctx.onCapabilitySuccess(creds.keyId, 'music')
  const doneJob = ctx.jobStore.patch(job.id, {
    status: 'completed',
    artifactPath: saved.path,
    mime: saved.mime,
    bytes: saved.bytes,
    completedAt: Date.now(),
  })!
  return { ...mediaJobRecordToResult(doneJob), ...(model ? { model } : {}), durationMs: Date.now() - startedAt }
}
