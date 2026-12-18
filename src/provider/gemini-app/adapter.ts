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
import { GEMINI_APP_MODEL_LINEUP } from '../../common/gemini-app-models.ts'
import {
  buildHandoffJobSpec,
  classifyGeminiAppFault,
} from '../../domain/gemini-app/handoff-contract.ts'
import type { GeminiAppPool } from '../../domain/gemini-app/pool.ts'
import type { GeminiAppSlotCoordinator } from '../../domain/gemini-app/slot.ts'
import type { GeminiDesktopDriver, GeminiDriverRegistry } from '../../runtime/gemini-app/driver.ts'
import {
  cleanupHandoffJob,
  ensureGitExclude,
  prepareHandoffJob,
  watchHandoffJob,
  type HandoffStreamEvent,
} from '../../runtime/gemini-app/handoff-watcher.ts'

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
}

function extractMessageParts(content: unknown): { text: string; attachments: string[] } {
  if (typeof content === 'string') return { text: content.trim(), attachments: [] }
  if (!Array.isArray(content)) return { text: '', attachments: [] }
  const textParts: string[] = []
  const attachments: string[] = []
  for (const raw of content) {
    if (!raw || typeof raw !== 'object') continue
    const b = raw as Record<string, unknown>
    if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
      textParts.push(b.text.trim())
      continue
    }
    const att = b.attachment && typeof b.attachment === 'object' ? (b.attachment as Record<string, unknown>) : b
    const path = typeof att.path === 'string' ? att.path.trim() : ''
    const name = typeof att.name === 'string' ? att.name.trim() : ''
    if (path) attachments.push(name ? `${name} (${path})` : path)
  }
  return { text: textParts.join('\n').trim(), attachments }
}

function buildTaskPrompt(options: GenerateOptions): string {
  const rawSystem = (options as { system?: unknown }).system
  const systemParts: string[] = []
  if (typeof rawSystem === 'string' && rawSystem.trim()) systemParts.push(rawSystem.trim())

  const turns: Array<{ role: string; text: string; attachments: string[] }> = []
  for (const msg of options.messages) {
    if (!msg) continue
    const { text, attachments } = extractMessageParts(msg.content)
    if (!text && attachments.length === 0) continue
    if (msg.role === 'system') {
      if (text) systemParts.push(text)
      continue
    }
    turns.push({ role: msg.role, text, attachments })
  }

  if (turns.length === 0) return ''
  const lastTurn = turns[turns.length - 1]!
  if (
    systemParts.length === 0 &&
    turns.length === 1 &&
    lastTurn.role === 'user' &&
    lastTurn.attachments.length === 0
  ) {
    return lastTurn.text
  }

  const sections: string[] = []
  if (systemParts.length > 0) {
    sections.push(`[System Instructions]\n${systemParts.join('\n\n')}`)
  }
  const priorTurns = turns.slice(0, -1)
  if (priorTurns.length > 0) {
    const historyLines = priorTurns.map((t) => {
      const label = t.role === 'assistant' ? 'Assistant' : t.role === 'tool' ? 'Tool' : 'User'
      const attNote = t.attachments.length > 0 ? `\n[Attachments: ${t.attachments.join(', ')}]` : ''
      const body = t.text.length > 4_000 ? `${t.text.slice(0, 3_600)}\n…[truncated]` : t.text
      return `${label}: ${body}${attNote}`.trim()
    })
    sections.push(`[Conversation Context]\n${historyLines.join('\n\n')}`)
  }
  const lastAtt = lastTurn.attachments.length > 0
    ? `\n\n[Attached Images / Files]\n${lastTurn.attachments.map((a) => `- ${a}`).join('\n')}`
    : ''
  sections.push(`[Current Request]\n${lastTurn.text}${lastAtt}`)
  return sections.join('\n\n')
}

function computeResultDelta(resultMarkdown: string, accumulatedText: string): string {
  if (resultMarkdown.trim() === '') return ''
  if (accumulatedText.length === 0) return resultMarkdown
  if (resultMarkdown === accumulatedText) return ''
  if (resultMarkdown.startsWith(accumulatedText)) return resultMarkdown.slice(accumulatedText.length)
  return `\n\n${resultMarkdown}`
}

async function* observeTaskEvents(
  spec: HandoffJobSpec,
  driver: GeminiDesktopDriver,
  account: GeminiAppAccount,
  signal: AbortSignal | undefined,
  idleTimeoutMs: number,
): AsyncIterable<HandoffStreamEvent> {
  if (account.driverKind !== 'remote-worker' || typeof driver.pollStatus !== 'function') {
    yield* watchHandoffJob(spec, {
      ...(signal ? { signal } : {}),
      pollIntervalMs: 100,
      idleTimeoutMs,
    })
    return
  }

  const remoteAc = new AbortController()
  const onParentAbort = (): void => remoteAc.abort()
  signal?.addEventListener('abort', onParentAbort, { once: true })

  let sawLocalProgress = false
  let lastRemotePhase = ''
  let lastRemoteSummary = ''
  let lastActivityAt = Date.now()
  const pollMs = 500

  try {
    const localIter = watchHandoffJob(spec, {
      signal: remoteAc.signal,
      pollIntervalMs: 100,
      idleTimeoutMs,
    })[Symbol.asyncIterator]()

    let nextLocal: Promise<IteratorResult<HandoffStreamEvent>> | null = localIter.next()
    while (true) {
      if (signal?.aborted) return
      const timer = new Promise<'poll'>((r) => setTimeout(() => r('poll'), pollMs))
      const race = await Promise.race([
        nextLocal.then((res) => ({ tag: 'local' as const, res })),
        timer.then(() => ({ tag: 'poll' as const })),
      ])

      if (race.tag === 'local') {
        if (race.res.done) return
        sawLocalProgress = true
        lastActivityAt = Date.now()
        yield race.res.value
        nextLocal = localIter.next()
        continue
      }

      if (sawLocalProgress) continue
      const remoteEvt = await driver.pollStatus(spec.jobId, signal, account)
      if (!remoteEvt) {
        if (idleTimeoutMs > 0 && Date.now() - lastActivityAt >= idleTimeoutMs) {
          throw new Error(`handoff job ${spec.jobId} timed out after ${idleTimeoutMs}ms of inactivity`)
        }
        continue
      }
      lastActivityAt = Date.now()
      const sig = `${remoteEvt.phase}:${remoteEvt.deltaText ?? ''}:${remoteEvt.message ?? ''}:${remoteEvt.takeoverReason ?? ''}`
      if (sig !== lastRemoteSummary || remoteEvt.phase !== lastRemotePhase) {
        lastRemotePhase = remoteEvt.phase
        lastRemoteSummary = sig
        yield { kind: 'progress', progress: remoteEvt }
      }
      if (remoteEvt.phase === 'completed') {
        return
      }
      if (remoteEvt.phase === 'failed' || remoteEvt.phase === 'cancelled') {
        return
      }
    }
  } finally {
    remoteAc.abort()
    signal?.removeEventListener('abort', onParentAbort)
  }
}

export class GeminiTaskAdapter extends LlmAdapter {
  private readonly deps: GeminiTaskAdapterDeps

  constructor(deps: GeminiTaskAdapterDeps) {
    super()
    this.deps = deps
  }

  override providerInfo(_provider: string): LlmProviderInfo {
    return { id: GEMINI_APP_PROVIDER_ID, name: 'Gemini App (Task Mode)' }
  }

  override async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    return GEMINI_APP_MODEL_LINEUP.map((m) => ({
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
    let emittedFinalResult = false
    const jobId = this.deps.createJobId?.() ?? `task-${randomUUID().slice(0, 12)}`
    const spec: HandoffJobSpec = buildHandoffJobSpec(workdir, jobId)
    const idleTimeoutMs = cfg.taskIdleTimeoutMs ?? 300_000

    try {
      ensureGitExclude(workdir)
      await prepareHandoffJob(spec, promptText)

      const proxyEndpoint = account.proxyUrl ? this.deps.getProxyEndpoint?.() : undefined
      await this.deps.slot.withDispatchLock(
        async () => {
          await driver.ensureRunning(options.signal, account)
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
      await cleanupHandoffJob(spec)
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
    let accumulatedText = ''
    let emittedFinalResult = false
    for await (const evt of observeTaskEvents(spec, driver, account, signal, idleTimeoutMs)) {
      if (evt.kind === 'progress' && evt.progress) {
        const p = evt.progress
        if (p.deltaText) {
          if (!blockStarted) {
            blockStarted = true
            yield { type: 'block-start', index: 0, blockType: 'text' }
          }
          accumulatedText += p.deltaText
          yield { type: 'text-delta', index: 0, text: p.deltaText }
        }
        if (p.phase === 'awaiting_takeover') {
          this.deps.pool.recordFault(
            account.id,
            classifyGeminiAppFault('TAKEOVER_REQUIRED', p.takeoverReason ?? 'Confirmation required in Gemini App'),
          )
          this.deps.onPoolMutated?.()
          void driver.focusForTakeover?.(spec.jobId, account).catch(() => undefined)
          const note = `\n[Gemini App 需要人工确认：${p.takeoverReason ?? '请在 Gemini 桌面端确认后继续'}]\n`
          if (!blockStarted) {
            blockStarted = true
            yield { type: 'block-start', index: 0, blockType: 'text' }
          }
          accumulatedText += note
          yield { type: 'text-delta', index: 0, text: note }
        }
        if (p.phase === 'failed') {
          throw new Error(p.errorCode ?? p.message ?? 'Gemini App task failed')
        }
      } else if (evt.kind === 'result' && evt.resultMarkdown !== undefined && !emittedFinalResult) {
        const delta = computeResultDelta(evt.resultMarkdown, accumulatedText)
        if (delta) {
          emittedFinalResult = true
          if (!blockStarted) {
            blockStarted = true
            yield { type: 'block-start', index: 0, blockType: 'text' }
          }
          accumulatedText += delta
          yield { type: 'text-delta', index: 0, text: delta }
        }
      }
    }
    return { blockStarted, accumulatedText }
  }
}
