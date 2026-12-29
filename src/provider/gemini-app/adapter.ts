// Peer DSH LlmAdapter for Gemini App (Task Mode).
// Decoupled from AgyAdapter: depends only on common/*, domain/gemini-app/*,
// and runtime/gemini-app/* (zero host imports, zero ratchet regressions).

import { randomUUID } from 'node:crypto'
import {
  LlmAdapter,
  LlmError,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import {
  GEMINI_APP_PROVIDER_ID,
  type GeminiAppAccount,
  type GeminiAppConfig,
  type GeminiAppDriverKind,
  type HandoffJobSpec,
} from '../../common/gemini-app-types.ts'
import { filterGeminiAppLineup, GEMINI_APP_MODEL_LINEUP } from '../../common/gemini-app-models.ts'
import {
  attachArchivePointer,
  buildHybridNativePrompt,
  canReuseSessionThread,
  computeFirstUserHint,
  computeMessageSurfaceChars,
  type SessionThreadState,
} from '../../common/gemini-app-session-prompt.ts'
import { writeContextTransferFile } from '../context-transfer-file.ts'
import {
  buildHandoffJobSpec,
  classifyGeminiAppFault,
} from '../../domain/gemini-app/handoff-contract.ts'
import type { GeminiAppPool } from '../../domain/gemini-app/pool.ts'
import type { GeminiAppSlotCoordinator } from '../../domain/gemini-app/slot.ts'
import type { DispatchTaskReceipt, GeminiDesktopDriver, GeminiDriverRegistry } from '../../runtime/gemini-app/driver.ts'
import {
  cleanupHandoffJob,
  ensureGitExclude,
  prepareHandoffJob,
} from '../../runtime/gemini-app/handoff-watcher.ts'
import { buildTaskPrompt, computeResultDelta, observeTaskEvents } from './handoff-stream.ts'
import { StreamHistory } from '../../common/stream-cap.ts'
import { streamNativeGeminiTurn } from './native-stream.ts'

export interface GeminiTaskAdapterDeps {
  readonly pool: GeminiAppPool
  readonly slot: GeminiAppSlotCoordinator
  readonly drivers: GeminiDriverRegistry
  readonly getConfig: () => GeminiAppConfig
  readonly resolveWorkdir: (sessionId?: string) => string
  readonly getProxyEndpoint?: () => string | undefined
  readonly supportedDriverKinds?: () => readonly GeminiAppDriverKind[]
  readonly onPoolMutated?: () => void
  readonly createJobId?: () => string
  readonly loadSessionThreads?: () => Map<string, SessionThreadState>
  readonly saveSessionThreads?: (threads: ReadonlyMap<string, SessionThreadState>) => void
  readonly writeArchiveFile?: (sessionKey: string, body: string) => Promise<string | null>
}

export class GeminiTaskAdapter extends LlmAdapter {
  private readonly deps: GeminiTaskAdapterDeps
  private readonly sessionThreads: Map<string, SessionThreadState>

  constructor(deps: GeminiTaskAdapterDeps) {
    super()
    this.deps = deps
    this.sessionThreads = deps.loadSessionThreads?.() ?? new Map<string, SessionThreadState>()
  }

  private saveThreadState(sessionId: string, state: SessionThreadState): void {
    if (!sessionId) return
    this.sessionThreads.set(sessionId, state)
    this.deps.saveSessionThreads?.(this.sessionThreads)
  }

  private deleteThreadState(sessionId: string): void {
    if (!sessionId) return
    if (this.sessionThreads.delete(sessionId)) {
      this.deps.saveSessionThreads?.(this.sessionThreads)
    }
  }

  private recordNativeThreadState(
    sessionId: string,
    accountId: string,
    meta: { threadTitle?: string; firstUserHint?: string },
    syncedMessageCount: number,
    lastSurfaceChars: number,
  ): void {
    if (!sessionId) return
    this.saveThreadState(sessionId, {
      accountId,
      ...(meta.threadTitle ? { threadTitle: meta.threadTitle } : {}),
      ...(meta.firstUserHint ? { firstUserHint: meta.firstUserHint } : {}),
      syncedMessageCount,
      lastSurfaceChars,
      updatedAt: Date.now(),
    })
  }

  override providerInfo(_provider: string): LlmProviderInfo {
    return { id: GEMINI_APP_PROVIDER_ID, name: 'Gemini App (Task Mode)' }
  }

  override async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    const snap = this.deps.pool.snapshot()
    const activeAcc = (snap.activeAccountId ? snap.accounts.find((a) => a.id === snap.activeAccountId) : undefined)
      ?? snap.accounts.find((a) => a.enabled && !a.authRequired)
    const lineup = filterGeminiAppLineup(activeAcc?.availableModels ?? activeAcc?.cachedUsageLimits?.availableModels)
    return lineup.map((m) => ({
      provider: GEMINI_APP_PROVIDER_ID,
      id: m.id,
      name: m.name,
      description: `${m.category} · Gemini App`,
      inputModalities: ['text', 'image'] as const,
    }))
  }

  override async resolveModel(_provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const cleanId = model.trim() || GEMINI_APP_MODEL_LINEUP[0]!.id
    const found = GEMINI_APP_MODEL_LINEUP.find((m) => m.id === cleanId)
    return {
      provider: GEMINI_APP_PROVIDER_ID,
      id: found?.id ?? cleanId,
      name: found?.name ?? cleanId,
      inputModalities: ['text', 'image'] as const,
      context: { contextWindow: found?.contextWindow ?? 1_000_000 },
      defaultMaxTokens: 16_384,
    }
  }

  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<{
    model: LlmResolvedModelInfo
    stream(options: GenerateOptions): AsyncIterable<StreamChunk>
  }> {
    if (signal?.aborted) throw new LlmError('aborted', 'ABORTED')
    const resolved = await this.resolveModel(provider, model)
    return {
      model: resolved,
      stream: (opts) => this.stream({ ...opts, signal: opts.signal ?? signal }),
    }
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const cfg = this.deps.getConfig()
    const promptText = buildTaskPrompt(options)
    if (!promptText) {
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }

    const workdir = this.deps.resolveWorkdir(
      typeof (options as { sessionId?: unknown }).sessionId === 'string'
        ? (options as { sessionId?: string }).sessionId
        : undefined,
    )
    const driverKinds = this.deps.supportedDriverKinds?.() ?? this.deps.drivers.listKinds()
    const tried = new Set<string>()
    const maxAttempts = Math.max(1, this.deps.pool.getAccounts().length)

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const account = this.deps.pool.selectAccount({
        avoidIds: tried,
        ...(driverKinds.length > 0 ? { driverKinds } : {}),
      })
      if (!account) {
        throw new LlmError('no eligible Gemini App account available', 'RATE_LIMIT')
      }
      tried.add(account.id)

      const outcome = yield* this.runSingleAttempt(account, workdir, promptText, options, cfg)
      if (outcome === 'done') {
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
    }
    throw new LlmError('all Gemini App accounts exhausted or failed', 'RATE_LIMIT')
  }

  /**
   * Execute a single turn targeting one specific Gemini App account id.
   * Throws an LlmError if that account fails so outer unified routing can
   * decide whether to fail over to OAuth, Gemini API Key, or AI Credits.
   */
  async *streamAccount(accountId: string, options: GenerateOptions): AsyncIterable<StreamChunk> {
    const cfg = this.deps.getConfig()
    const promptText = buildTaskPrompt(options)
    if (!promptText) {
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    const rawSid = (options as { sessionId?: unknown }).sessionId
    const workdir = this.deps.resolveWorkdir(
      rawSid !== undefined && rawSid !== null && String(rawSid).trim() !== ''
        ? String(rawSid).trim()
        : undefined,
    )
    const driverKinds = this.deps.supportedDriverKinds?.() ?? this.deps.drivers.listKinds()
    const account = this.deps.pool.selectAccount({ pinnedAccountId: accountId, driverKinds })
    if (!account) {
      throw new LlmError(`Gemini App account unavailable: ${accountId}`, 'RATE_LIMIT')
    }
    const outcome = yield* this.runSingleAttempt(account, workdir, promptText, options, cfg)
    if (outcome === 'done') {
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    throw new LlmError(`Gemini App account failed: ${accountId}`, 'RATE_LIMIT')
  }

  private async *runSingleAttempt(
    account: GeminiAppAccount,
    workdir: string,
    promptText: string,
    options: GenerateOptions,
    cfg: GeminiAppConfig,
  ): AsyncIterable<StreamChunk, 'done' | 'retry'> {
    const driver = this.deps.drivers.resolve(account.driverKind)
    const lease = await this.deps.slot.acquireIdentity({
      accountId: account.id,
      ...(account.proxyUrl ? { proxyUrl: account.proxyUrl } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      timeoutMs: cfg.slotWaitTimeoutMs,
    })

    let dispatched = false
    let blockStarted = false
    let accumulatedText = ''
    const rawSessionId = (options as { sessionId?: unknown }).sessionId
    const sessionId = rawSessionId !== undefined && rawSessionId !== null ? String(rawSessionId).trim() : ''
    const jobId = this.deps.createJobId?.() ?? `task-${randomUUID().slice(0, 12)}`
    const spec: HandoffJobSpec = buildHandoffJobSpec(workdir, jobId)
    const idleTimeoutMs = cfg.taskIdleTimeoutMs ?? 300_000
    const isNative = typeof driver.pollNativeTurn === 'function'

    try {
      // Cold-start/ensureRunning stays outside dispatchTimeoutMs so launching
      // Gemini.exe never starves the short UI dispatch lock.
      await driver.ensureRunning(options.signal, account)

      if (isNative) {
        const surfaceChars = computeMessageSurfaceChars(options.messages)
        const firstUserHint = computeFirstUserHint(options.messages)
        const nativeRes = yield* this.runNativeAttempt(driver, account, workdir, spec, sessionId, options, cfg, idleTimeoutMs, surfaceChars, (receipt) => {
          dispatched = true
          this.recordNativeThreadState(sessionId, account.id, {
            ...(receipt?.threadTitle ? { threadTitle: receipt.threadTitle } : {}),
            ...(receipt?.firstUserHint ?? firstUserHint ? { firstUserHint: receipt?.firstUserHint ?? firstUserHint } : {}),
          }, options.messages.length, surfaceChars)
        })
        accumulatedText = nativeRes.emittedText
        this.recordNativeThreadState(sessionId, account.id, {
          ...(nativeRes.threadTitle ? { threadTitle: nativeRes.threadTitle } : {}),
          ...(nativeRes.firstUserHint ?? firstUserHint ? { firstUserHint: nativeRes.firstUserHint ?? firstUserHint } : {}),
        }, options.messages.length, surfaceChars)
        this.deps.pool.recordSuccess(account.id)
        this.deps.onPoolMutated?.()
        return 'done'
      }

      ensureGitExclude(workdir)
      await prepareHandoffJob(spec, promptText)

      const proxyEndpoint = account.proxyUrl ? this.deps.getProxyEndpoint?.() : undefined
      await this.deps.slot.withDispatchLock(
        async () => {
          await driver.dispatchTask({
            spec,
            account,
            promptText,
            modelHint: options.model,
            ...(proxyEndpoint ? { proxyEndpoint } : {}),
            ...(options.signal ? { signal: options.signal } : {}),
          })
          dispatched = true
        },
        {
          ...(options.signal ? { signal: options.signal } : {}),
          timeoutMs: cfg.dispatchTimeoutMs,
        },
      )

      const result = yield* this.streamHandoffEvents(spec, driver, account, options.signal, idleTimeoutMs)
      accumulatedText = result.accumulatedText
      blockStarted = result.blockStarted

      if (blockStarted) {
        yield { type: 'block-end', index: 0, block: { type: 'text', text: accumulatedText } }
      }
      this.deps.pool.recordSuccess(account.id)
      this.deps.onPoolMutated?.()
      return 'done'
    } catch (err) {
      if (dispatched && options.signal?.aborted) {
        await driver.cancelTask?.(jobId, account).catch(() => undefined)
        if (isNative && sessionId) {
          const prev = this.sessionThreads.get(sessionId)
          if (prev && prev.accountId === account.id) {
            this.saveThreadState(sessionId, { ...prev, interrupted: true, updatedAt: Date.now() })
          }
        }
      }
      if (blockStarted) {
        yield { type: 'block-end', index: 0, block: { type: 'text', text: accumulatedText } }
      }
      const message = err instanceof Error ? err.message : String(err)
      const fault = classifyGeminiAppFault(message)
      const settled = this.deps.pool.recordFault(account.id, fault)
      this.deps.onPoolMutated?.()

      if (settled.circuitTripped || !fault.rotateAccount || accumulatedText.length > 0) {
        throw new LlmError(fault.message, fault.code === 'ABORTED' ? 'ABORTED' : 'UNKNOWN')
      }
      return 'retry'
    } finally {
      lease.release()
      if (!isNative) {
        await cleanupHandoffJob(spec)
      }
    }
  }

  private async *runNativeAttempt(
    driver: GeminiDesktopDriver,
    account: GeminiAppAccount,
    workdir: string,
    spec: HandoffJobSpec,
    sessionId: string,
    options: GenerateOptions,
    cfg: GeminiAppConfig,
    idleTimeoutMs: number,
    surfaceChars: number,
    markDispatched: (receipt?: DispatchTaskReceipt) => void,
  ): AsyncIterable<StreamChunk, { threadTitle?: string; firstUserHint?: string; emittedText: string; emittedReasoning: string }> {
    const prevThread = sessionId ? this.sessionThreads.get(sessionId) : undefined
    let isFollowUp = canReuseSessionThread(prevThread, account.id, options.messages.length, surfaceChars)
    let threadTitle = isFollowUp ? prevThread?.threadTitle : undefined
    let firstUserHint = isFollowUp ? prevThread?.firstUserHint : computeFirstUserHint(options.messages)
    const previousInterrupted = isFollowUp && prevThread?.interrupted === true
    const proxyEndpoint = account.proxyUrl ? this.deps.getProxyEndpoint?.() : undefined
    const writeArchive = this.deps.writeArchiveFile ?? writeContextTransferFile

    const dispatchOnce = async (followUp: boolean, targetTitle?: string, targetHint?: string): Promise<DispatchTaskReceipt> => {
      const built = buildHybridNativePrompt(options.messages, {
        isFollowUp: followUp,
        previousInterrupted: followUp && previousInterrupted,
      })
      let finalPrompt = built.inlinePrompt
      if (!finalPrompt) throw new Error('EXECUTION_FAILED: empty prompt')
      if (!followUp && built.archiveMarkdown) {
        const archivePath = await writeArchive(`gemini-app:${sessionId || spec.jobId}`, built.archiveMarkdown)
        if (archivePath) {
          finalPrompt = attachArchivePointer(finalPrompt, archivePath)
        }
      }
      return this.deps.slot.withDispatchLock(
        async () => {
          const r = await driver.dispatchTask({
            spec,
            account,
            promptText: finalPrompt,
            modelHint: options.model,
            nativeMode: true,
            isFollowUp: followUp,
            ...(targetTitle ? { threadTitle: targetTitle } : {}),
            ...(targetHint ? { firstUserHint: targetHint } : {}),
            ...(proxyEndpoint ? { proxyEndpoint } : {}),
            ...(options.signal ? { signal: options.signal } : {}),
          })
          markDispatched(r)
          return r
        },
        {
          ...(options.signal ? { signal: options.signal } : {}),
          timeoutMs: cfg.dispatchTimeoutMs,
        },
      )
    }

    let receipt: DispatchTaskReceipt
    try {
      receipt = await dispatchOnce(isFollowUp, threadTitle, firstUserHint)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (isFollowUp && msg.includes('THREAD_NOT_FOUND')) {
        this.deleteThreadState(sessionId)
        isFollowUp = false
        threadTitle = undefined
        firstUserHint = computeFirstUserHint(options.messages)
        receipt = await dispatchOnce(false, undefined, undefined)
      } else {
        throw err
      }
    }

    const res = yield* streamNativeGeminiTurn({
      driver,
      account,
      workdir,
      receipt,
      signal: options.signal,
      idleTimeoutMs,
      onTakeover: (reason) => {
        this.deps.pool.recordFault(account.id, classifyGeminiAppFault('TAKEOVER_REQUIRED', reason))
        this.deps.onPoolMutated?.()
      },
      onThreadTitle: (title) => {
        if (!sessionId) return
        const cur = this.sessionThreads.get(sessionId)
        this.saveThreadState(sessionId, {
          accountId: account.id,
          threadTitle: title,
          ...(cur?.firstUserHint ?? receipt.firstUserHint ?? firstUserHint
            ? { firstUserHint: cur?.firstUserHint ?? receipt.firstUserHint ?? firstUserHint }
            : {}),
          syncedMessageCount: cur?.syncedMessageCount ?? options.messages.length,
          lastSurfaceChars: cur?.lastSurfaceChars ?? surfaceChars,
          updatedAt: Date.now(),
        })
      },
    })
    return {
      ...res,
      ...(receipt.firstUserHint ?? firstUserHint ? { firstUserHint: receipt.firstUserHint ?? firstUserHint } : {}),
    }
  }

  private async *streamHandoffEvents(
    spec: HandoffJobSpec,
    driver: GeminiDesktopDriver,
    account: GeminiAppAccount,
    signal: AbortSignal | undefined,
    idleTimeoutMs: number,
  ): AsyncIterable<StreamChunk, { blockStarted: boolean; accumulatedText: string }> {
    let blockStarted = false
    const history = new StreamHistory()
    let emittedFinalResult = false
    for await (const evt of observeTaskEvents(spec, driver, account, signal, idleTimeoutMs)) {
      if (evt.kind === 'progress' && evt.progress) {
        const p = evt.progress
        if (p.deltaText) {
          if (!blockStarted) {
            blockStarted = true
            yield { type: 'block-start', index: 0, blockType: 'text' }
          }
          history.append(p.deltaText)
          yield { type: 'text-delta', index: 0, text: p.deltaText }
        }
        if (p.phase === 'awaiting_takeover') {
          this.deps.pool.recordFault(
            account.id,
            classifyGeminiAppFault('TAKEOVER_REQUIRED', p.takeoverReason ?? 'Confirmation required in Gemini App'),
          )
          this.deps.onPoolMutated?.()
          // Stay silent: never steal foreground focus from the user's active IDE/DSH window.
          const note = `\n[Gemini App 需要首次授权目录或人工确认：${p.takeoverReason ?? '请在 Gemini 桌面端点击一次 Allow 后自动继续'}]\n`
          if (!blockStarted) {
            blockStarted = true
            yield { type: 'block-start', index: 0, blockType: 'text' }
          }
          history.append(note)
          yield { type: 'text-delta', index: 0, text: note }
        }
        if (p.phase === 'failed') {
          throw new Error(p.errorCode ?? p.message ?? 'Gemini App task failed')
        }
      } else if (evt.kind === 'result' && evt.resultMarkdown !== undefined && !emittedFinalResult) {
        const delta = evt.resultMarkdown.trim() === '' ? '' : history.delta(evt.resultMarkdown, (prev, next) => computeResultDelta(next, prev), '\n\n')
        if (delta) {
          emittedFinalResult = true
          if (!blockStarted) {
            blockStarted = true
            yield { type: 'block-start', index: 0, blockType: 'text' }
          }
          history.append(delta)
          yield { type: 'text-delta', index: 0, text: delta }
        }
      }
    }
    return { blockStarted, accumulatedText: history.text }
  }
}
