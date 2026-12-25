// Gemini App Desktop (Chat Mode) media & Deep Research backend adapter.
// Reuses GeminiAppPool + GeminiDriverRegistry + EgressConcurrencyCoordinator:
// - Same effective proxy/direct egress is strictly serialized (+ stagger jitter).
// - Distinct proxies across isolated Windows profiles / remote workers execute in parallel!
// - Same desktop window instance is strictly serialized so UI threads never collide.
// - Downloads land in per-profile isolated directories (Windows) and pass hard
//   magic-byte + size-stability verification before acceptance.

import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  GeminiAppAccount,
  GeminiAppChatTool,
  GeminiAppDriverKind,
} from '../../common/gemini-app-types.ts'
import type {
  MediaArtifactResult,
  MediaCapability,
  MediaGenerationRequest,
  MediaJobRecord,
  ResearchRequest,
} from '../../common/media-capability-types.ts'
import type { PluginConfig } from '../../common/types.ts'
import { buildHandoffJobSpec } from '../../domain/gemini-app/handoff-contract.ts'
import {
  EgressConcurrencyCoordinator,
  instanceKeyForGeminiApp,
  normalizeEgressKey,
} from '../../domain/media/egress-concurrency.ts'
import type { GeminiDesktopDriver, GeminiDriverRegistry } from '../../runtime/gemini-app/driver.ts'
import {
  copyMediaArtifact,
  detectCompletedDownload,
  extForMediaMime,
  sanitizeArtifactStem,
  snapshotDirectoryFiles,
  verifyMediaArtifact,
} from './artifacts.ts'
import type { UnifiedMediaOrResearchReq } from './gemini-api-backend.ts'
import type { MediaJobStore } from './job-store.ts'
import type { MediaAttemptOutcome, MediaBackendAdapter, MediaCandidate } from './orchestrator.ts'

export interface GeminiAppPoolPort {
  isEnabled(): boolean
  supportedDriverKinds(): readonly GeminiAppDriverKind[]
  getAccount(id: string): GeminiAppAccount | undefined
  isAccountKnownSignedOut(id: string): boolean
  selectAccountForCapability(capability: MediaCapability, avoidIds: ReadonlySet<string>): GeminiAppAccount | null
  effectiveProxyFor(account: GeminiAppAccount): string | undefined
  recordCapabilityCooldown(id: string, capability: MediaCapability, durationMs: number, reason?: string, unsupported?: boolean): void
  clearCapabilityCooldown(id: string, capability?: MediaCapability): void
  recordSuccess(id: string): void
}

export interface GeminiAppMediaBackendDeps {
  readonly pool: GeminiAppPoolPort
  readonly drivers: GeminiDriverRegistry
  readonly jobStore: MediaJobStore
  readonly getConfig: () => PluginConfig
  readonly resolveOutputDir: () => string
  readonly resolveDownloadRoot: () => string
  readonly resolveWorkdir: () => string
  readonly coordinator?: EgressConcurrencyCoordinator
  readonly pollIntervalMs?: number
  readonly egressStaggerMs?: number
}

function chatToolForCapability(capability: MediaCapability): GeminiAppChatTool {
  if (capability === 'image') return 'image'
  if (capability === 'video') return 'video'
  if (capability === 'music') return 'music'
  if (capability === 'deep_research') return 'deep_research'
  return 'none'
}

function formatChatPrompt(capability: MediaCapability, wrapped: UnifiedMediaOrResearchReq): string {
  if (wrapped.kind === 'research') return wrapped.req.query
  const req = wrapped.req
  const extras: string[] = []
  if (req.aspectRatio) extras.push(`Aspect ratio: ${req.aspectRatio}`)
  if (req.durationSeconds) extras.push(`Duration: ${req.durationSeconds}s`)
  if (req.genre) extras.push(`Genre: ${req.genre}`)
  if (req.vocals === false) extras.push('Instrumental only, no vocals')
  if (capability === 'video' && req.format === 'gif') extras.push('Output as animated GIF')
  return extras.length > 0 ? `${req.prompt}\n\n(${extras.join(' · ')})` : req.prompt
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

export class GeminiAppMediaBackend implements MediaBackendAdapter<UnifiedMediaOrResearchReq> {
  readonly id = 'gemini_app' as const
  readonly supportedCapabilities: readonly MediaCapability[] = ['image', 'video', 'music', 'deep_research']
  private readonly deps: GeminiAppMediaBackendDeps
  private readonly coordinator: EgressConcurrencyCoordinator
  private readonly inflightControllers = new Map<string, AbortController>()

  constructor(deps: GeminiAppMediaBackendDeps) {
    this.deps = deps
    this.coordinator = deps.coordinator ?? new EgressConcurrencyCoordinator()
  }

  isAvailable(capability: MediaCapability): boolean {
    if (!this.deps.pool.isEnabled()) return false
    if (!this.supportedCapabilities.includes(capability)) return false
    const acc = this.deps.pool.selectAccountForCapability(capability, new Set())
    if (!acc || this.deps.pool.isAccountKnownSignedOut(acc.id)) return false
    return this.deps.drivers.has(acc.driverKind)
  }

  listCandidates(capability: MediaCapability, avoidIds: ReadonlySet<string>): readonly MediaCandidate[] {
    if (!this.deps.pool.isEnabled()) return []
    const localAvoid = new Set<string>(avoidIds)
    for (let i = 0; i < 16; i++) {
      const acc = this.deps.pool.selectAccountForCapability(capability, localAvoid)
      if (!acc) return []
      if (!this.deps.pool.isAccountKnownSignedOut(acc.id) && this.deps.drivers.has(acc.driverKind)) {
        return [{ id: acc.id, alias: acc.alias }]
      }
      localAvoid.add(acc.id)
    }
    return []
  }

  recordSuccess(candidate: MediaCandidate, capability: MediaCapability): void {
    this.deps.pool.clearCapabilityCooldown(candidate.id, capability)
    this.deps.pool.recordSuccess(candidate.id)
  }

  recordFailure(
    candidate: MediaCandidate,
    capability: MediaCapability,
    opts: { readonly durationMs: number; readonly reason: string; readonly unsupported: boolean },
  ): void {
    this.deps.pool.recordCapabilityCooldown(candidate.id, capability, opts.durationMs, opts.reason, opts.unsupported)
  }

  cancelJob(jobId: string): boolean {
    const ctrl = this.inflightControllers.get(jobId)
    if (!ctrl) return false
    ctrl.abort()
    this.inflightControllers.delete(jobId)
    this.deps.jobStore.patch(jobId, { status: 'cancelled', errorCode: 'ABORTED', error: 'Cancelled by user', completedAt: Date.now() })
    return true
  }

  async execute(
    capability: MediaCapability,
    wrapped: UnifiedMediaOrResearchReq,
    candidate: MediaCandidate,
    signal?: AbortSignal,
  ): Promise<MediaAttemptOutcome> {
    const startedAt = Date.now()
    const account = this.deps.pool.getAccount(candidate.id)
    if (!account) {
      return {
        result: { ok: false, capability, status: 'failed', backend: this.id, accountId: candidate.id, durationMs: 0, attempts: 1, code: 'NO_ACCOUNT', error: `Gemini App account not found: ${candidate.id}` },
      }
    }
    const driver = this.deps.drivers.resolve(account.driverKind)
    if (typeof driver.pollChatMediaTurn !== 'function') {
      return {
        result: { ok: false, capability, status: 'failed', backend: this.id, accountId: account.id, durationMs: 0, attempts: 1, code: 'NO_BACKEND', error: `Driver ${driver.kind} does not support Chat-mode media polling` },
      }
    }

    const cfg = this.deps.getConfig()
    const prompt = wrapped.kind === 'research' ? wrapped.req.query : wrapped.req.prompt
    const wantsWait = wrapped.kind === 'research' ? wrapped.req.wait === true : (wrapped.req.wait ?? capability === 'image')
    const syncWaitMs = wrapped.kind === 'research'
      ? (wrapped.req.syncWaitMs ?? cfg.mediaSyncWaitMs)
      : (wrapped.req.syncWaitMs ?? (capability === 'image' ? cfg.imageTimeoutMs : cfg.mediaSyncWaitMs))
    const hardTimeoutMs = wrapped.kind === 'research'
      ? (wrapped.req.timeoutMs ?? cfg.mediaJobTimeoutMs)
      : (wrapped.req.timeoutMs ?? (capability === 'image' ? cfg.imageTimeoutMs : cfg.mediaJobTimeoutMs))

    const jobId = `job_app_${randomUUID().slice(0, 10)}`
    const now = Date.now()
    this.deps.jobStore.upsert({
      id: jobId,
      capability,
      status: 'running',
      backend: this.id,
      accountId: account.id,
      prompt,
      createdAt: now,
      updatedAt: now,
    })

    const bgController = new AbortController()
    this.inflightControllers.set(jobId, bgController)
    const runPromise = this.runIsolatedChatTurn(jobId, capability, wrapped, account, driver, hardTimeoutMs, bgController.signal)
      .finally(() => { this.inflightControllers.delete(jobId) })

    if (wantsWait || syncWaitMs >= hardTimeoutMs) {
      const onCallerAbort = (): void => { bgController.abort() }
      signal?.addEventListener('abort', onCallerAbort, { once: true })
      try {
        return { result: await runPromise }
      } finally {
        signal?.removeEventListener('abort', onCallerAbort)
      }
    }

    // Async long-job mode: wait up to `syncWaitMs`, then return durable `jobId` while work continues in background.
    const raced = await Promise.race([
      runPromise.then((res) => ({ done: true as const, res })),
      sleepAbortable(syncWaitMs, signal).then(() => ({ done: false as const })),
    ])
    if (raced.done) return { result: raced.res }
    return {
      result: {
        ok: true,
        capability,
        status: 'running',
        jobId,
        backend: this.id,
        accountId: account.id,
        durationMs: Date.now() - startedAt,
        attempts: 1,
      },
    }
  }

  private async runIsolatedChatTurn(
    jobId: string,
    capability: MediaCapability,
    wrapped: UnifiedMediaOrResearchReq,
    account: GeminiAppAccount,
    driver: GeminiDesktopDriver,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<MediaArtifactResult> {
    const startedAt = Date.now()
    const egressKey = normalizeEgressKey(this.deps.pool.effectiveProxyFor(account))
    const instanceKey = instanceKeyForGeminiApp(account)

    try {
      return await this.coordinator.run(
        { egressKey, instanceKey, staggerMs: this.deps.egressStaggerMs ?? 450, signal },
        async () => this.executeOnDriver(jobId, capability, wrapped, account, driver, timeoutMs, startedAt, signal),
      )
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const code = msg.includes('UI_SELECTOR_DRIFT')
        ? 'UI_SELECTOR_DRIFT'
        : msg.includes('PERMISSION_DENIED') || msg.includes('AUTH_REQUIRED')
          ? 'AUTH_ERROR'
          : msg.includes('ABORTED')
            ? 'ABORTED'
            : 'EXECUTION_FAILED'
      this.deps.jobStore.patch(jobId, { status: code === 'ABORTED' ? 'cancelled' : 'failed', errorCode: code, error: msg, completedAt: Date.now() })
      return { ok: false, capability, status: code === 'ABORTED' ? 'cancelled' : 'failed', jobId, backend: this.id, accountId: account.id, durationMs: Date.now() - startedAt, attempts: 1, code, error: msg }
    }
  }

  private async executeOnDriver(
    jobId: string,
    capability: MediaCapability,
    wrapped: UnifiedMediaOrResearchReq,
    account: GeminiAppAccount,
    driver: GeminiDesktopDriver,
    timeoutMs: number,
    startedAt: number,
    signal: AbortSignal,
  ): Promise<MediaArtifactResult> {
    const downloadDir = driver.prepareDownloadDir?.(account, this.deps.resolveDownloadRoot()) ?? null
    const knownDownloads = downloadDir ? await snapshotDirectoryFiles(downloadDir) : new Set<string>()
    const chatTool = chatToolForCapability(capability)
    const promptText = formatChatPrompt(capability, wrapped)

    await driver.ensureRunning(signal, account)
    await driver.switchAccount(account, signal)

    const spec = buildHandoffJobSpec(this.deps.resolveWorkdir(), jobId)
    const receipt = await driver.dispatchTask({
      spec,
      account,
      promptText,
      appMode: 'chat',
      chatTool,
      nativeMode: true,
      ...(downloadDir ? { downloadDir } : {}),
      signal,
    })

    const pollMs = Math.max(500, this.deps.pollIntervalMs ?? 2_000)
    const deadline = startedAt + Math.max(5_000, timeoutMs)
    let downloadTriggered = false

    while (Date.now() < deadline) {
      if (signal.aborted) {
        await driver.cancelTask?.(jobId, account).catch(() => undefined)
        this.deps.jobStore.patch(jobId, { status: 'cancelled', errorCode: 'ABORTED', error: 'Cancelled', completedAt: Date.now() })
        return { ok: false, capability, status: 'cancelled', jobId, backend: this.id, accountId: account.id, durationMs: Date.now() - startedAt, attempts: 1, code: 'ABORTED', error: 'Cancelled' }
      }
      const snap = await driver.pollChatMediaTurn!({
        account,
        chatTool,
        prevRespCount: receipt.beforeRespCount ?? 0,
        ...(receipt.beforeRespId ? { prevRespId: receipt.beforeRespId } : {}),
        autoConfirmResearch: capability === 'deep_research',
        triggerDownload: capability !== 'deep_research' && !downloadTriggered,
        signal,
      })
      if (snap?.phase === 'quota_reached') {
        const msg = snap.quotaMessage ?? `Gemini App ${capability} quota reached`
        this.deps.jobStore.patch(jobId, { status: 'failed', errorCode: 'QUOTA_EXHAUSTED', error: msg, completedAt: Date.now() })
        return { ok: false, capability, status: 'failed', jobId, backend: this.id, accountId: account.id, durationMs: Date.now() - startedAt, attempts: 1, code: 'QUOTA_EXHAUSTED', error: msg }
      }
      if (snap?.phase === 'awaiting_takeover') {
        const msg = snap.errorMessage ?? 'Gemini App requires interactive confirmation (e.g. Save dialog)'
        this.deps.jobStore.patch(jobId, { status: 'failed', errorCode: 'TAKEOVER_REQUIRED', error: msg, completedAt: Date.now() })
        return { ok: false, capability, status: 'failed', jobId, backend: this.id, accountId: account.id, durationMs: Date.now() - startedAt, attempts: 1, code: 'TAKEOVER_REQUIRED', error: msg }
      }
      if (snap?.downloadTriggered) downloadTriggered = true

      if (capability === 'deep_research' && snap?.phase === 'completed' && snap.responseText) {
        return this.finalizeResearchReport(jobId, wrapped, account, snap.responseText, startedAt)
      }
      if (capability !== 'deep_research' && downloadDir && (downloadTriggered || snap?.phase === 'completed')) {
        const found = await detectCompletedDownload(downloadDir, knownDownloads, capability, startedAt, 300)
        if (found) {
          return this.finalizeDownloadedMedia(jobId, capability, wrapped, account, found, startedAt)
        }
      }
      await sleepAbortable(pollMs, signal)
    }

    this.deps.jobStore.patch(jobId, { status: 'failed', errorCode: 'TIMEOUT', error: `Gemini App ${capability} timed out after ${timeoutMs}ms`, completedAt: Date.now() })
    return { ok: false, capability, status: 'failed', jobId, backend: this.id, accountId: account.id, durationMs: Date.now() - startedAt, attempts: 1, code: 'TIMEOUT', error: `Gemini App ${capability} timed out after ${timeoutMs}ms` }
  }

  private async finalizeResearchReport(
    jobId: string,
    wrapped: UnifiedMediaOrResearchReq,
    account: GeminiAppAccount,
    reportText: string,
    startedAt: number,
  ): Promise<MediaArtifactResult> {
    const outDir = this.deps.resolveOutputDir()
    await mkdir(outDir, { recursive: true })
    const rawPath = join(outDir, `${sanitizeArtifactStem(undefined, 'agy-research')}.md`)
    await writeFile(rawPath, reportText.trim() + '\n', 'utf8')
    const outPath = wrapped.kind === 'research' ? wrapped.req.outPath : undefined
    const finalPath = outPath ? await copyMediaArtifact(rawPath, outPath) : rawPath
    const bytes = Buffer.byteLength(reportText.trim() + '\n', 'utf8')
    this.deps.jobStore.patch(jobId, { status: 'completed', artifactPath: finalPath, mime: 'text/markdown', bytes, reportText: reportText.trim(), completedAt: Date.now() })
    return { ok: true, capability: 'deep_research', status: 'completed', jobId, backend: this.id, accountId: account.id, path: finalPath, mime: 'text/markdown', bytes, reportText: reportText.trim(), durationMs: Date.now() - startedAt, attempts: 1 }
  }

  private async finalizeDownloadedMedia(
    jobId: string,
    capability: MediaCapability,
    wrapped: UnifiedMediaOrResearchReq,
    account: GeminiAppAccount,
    downloadedPath: string,
    startedAt: number,
  ): Promise<MediaArtifactResult> {
    const req = wrapped.kind === 'media' ? wrapped.req : undefined
    const v = await verifyMediaArtifact(downloadedPath, capability, {
      ...(req?.aspectRatio ? { aspectRatio: req.aspectRatio } : {}),
      ...(req?.maxBytes !== undefined ? { maxBytes: req.maxBytes } : {}),
    })
    if (!v.ok) {
      this.deps.jobStore.patch(jobId, { status: 'failed', errorCode: v.code, error: v.error, completedAt: Date.now() })
      return { ok: false, capability, status: 'failed', jobId, backend: this.id, accountId: account.id, durationMs: Date.now() - startedAt, attempts: 1, code: v.code, error: v.error }
    }
    const outDir = this.deps.resolveOutputDir()
    await mkdir(outDir, { recursive: true })
    const stem = sanitizeArtifactStem(req?.name, `agy-${capability}`)
    const staged = await copyMediaArtifact(v.artifact.path, join(outDir, `${stem}.${extForMediaMime(v.artifact.mime)}`))
    const finalPath = req?.outPath ? await copyMediaArtifact(staged, req.outPath) : staged
    this.deps.jobStore.patch(jobId, { status: 'completed', artifactPath: finalPath, mime: v.artifact.mime, bytes: v.artifact.bytes, ...(v.artifact.width !== undefined ? { width: v.artifact.width } : {}), ...(v.artifact.height !== undefined ? { height: v.artifact.height } : {}), completedAt: Date.now() })
    return {
      ok: true,
      capability,
      status: 'completed',
      jobId,
      backend: this.id,
      accountId: account.id,
      path: finalPath,
      mime: v.artifact.mime,
      bytes: v.artifact.bytes,
      ...(v.artifact.width !== undefined ? { width: v.artifact.width } : {}),
      ...(v.artifact.height !== undefined ? { height: v.artifact.height } : {}),
      durationMs: Date.now() - startedAt,
      attempts: 1,
    }
  }
}
