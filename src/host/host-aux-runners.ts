// Auxiliary host runners extracted from createHostServices:
// translation stream driver, BTW context/service factory, and `/aplan` forced-plan guard.
import type { Context } from '@deepseek-ai/cordis'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createUserMessage, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Semaphore } from '../common/semaphore.ts'
import { Err, PROVIDER_ID, type PluginConfig } from '../common/types.ts'
import { BtwService, type BtwContextSnapshot, type BtwOneShotRequest, type BtwOneShotResult } from '../features/btw/service.ts'
import type { TranslationRunnerRequest, TranslationRunnerResult } from '../features/translation/types.ts'
import type { TranslationWorkerPool } from '../features/translation/worker.ts'
import { findBrainDir } from '../runtime/agy/db/paths.ts'
import type { CommandDeps } from './commands/command-context.ts'
import { extractLiveRunProgress, extractRecentHistory, type SessionLike } from './commands/slash-context.ts'
import type { GeminiKeyPoolManager } from './gemini-key-pool.ts'
import type { ModelCatalog } from './models.ts'
import { resolveDirectoryChain, runAgyOnce } from './oneshot.ts'
import type { AccountPoolManager } from './pool.ts'
import type { SessionStore } from './sessions.ts'

export type { BtwOneShotRequest, BtwOneShotResult }

export async function runTranslationStream(
  ctx: Context,
  getConfig: () => PluginConfig,
  log: (msg: string) => void,
  req: TranslationRunnerRequest,
  workerPool?: TranslationWorkerPool,
): Promise<TranslationRunnerResult> {
  if (workerPool !== undefined) {
    const fast = await workerPool.tryTranslate(req)
    if (fast !== null) return fast
  }
  const startedAt = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(new Error('translation timed out after ' + req.timeoutMs + 'ms')),
    Math.max(1_000, req.timeoutMs),
  )
  timer.unref?.()
  const signal = req.signal === undefined ? controller.signal : AbortSignal.any([req.signal, controller.signal])
  try {
    const messages = [createUserMessage({ content: [{ type: 'text', text: req.prompt }], source: { kind: 'user' } })]
    const options = {
      provider: PROVIDER_ID,
      model: req.model,
      ...(req.sessionId === undefined ? {} : { sessionId: req.sessionId }),
      messages,
      maxTokens: req.maxTokens,
      ...(req.effort === undefined || req.effort === '' ? {} : { reasoningEffort: req.effort }),
      purpose: 'translation',
      signal,
      ...(getConfig().translateBindConversation && req.setup !== undefined
        ? { agyTranslateSession: { setup: req.setup, text: req.text ?? req.prompt } }
        : {}),
    } as unknown as GenerateOptions
    let text = ''
    let failure: { code?: string; message?: string } | null = null
    let finishKind: string | undefined
    const stream = ctx.llm.stream(options) as AsyncIterable<StreamChunk>
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') {
        text += chunk.text
      } else if (chunk.type === 'finish') {
        const reason = chunk.reason
        finishKind = reason.kind
        if (reason.kind === 'error' || reason.kind === 'aborted') {
          const f = (reason as { failure?: { code?: string; message?: string } }).failure
          failure = {
            ...(f?.code === undefined ? {} : { code: f.code }),
            ...(f?.message === undefined ? {} : { message: f.message }),
          }
        }
      }
    }
    const durationMs = Date.now() - startedAt
    if (failure !== null) {
      return {
        ok: false,
        text: text.trim(),
        durationMs,
        ...(failure.code === undefined ? {} : { code: failure.code }),
        ...(failure.message === undefined ? {} : { error: failure.message }),
      }
    }
    const trimmed = text.trim()
    if (trimmed === '') {
      const detail = finishKind === undefined ? '' : ' (finish: ' + finishKind + ')'
      log(
        'translation produced no text: model=' + req.model
          + ' effort=' + (req.effort === undefined || req.effort === '' ? '-' : req.effort)
          + ' durationMs=' + durationMs + detail,
      )
      return { ok: false, text: '', durationMs, code: Err.EMPTY_RESPONSE, error: 'the translate model returned no text' + detail }
    }
    return { ok: true, text: trimmed, durationMs }
  } catch (e) {
    const err = e as { code?: string; message?: string }
    return { ok: false, text: '', durationMs: Date.now() - startedAt, ...(err.code === undefined ? {} : { code: err.code }), error: err.message ?? String(e) }
  } finally {
    clearTimeout(timer)
  }
}

function resolveMainTranscriptPath(opts: {
  sessionId: string
  activeRun: CommandDeps['activeRun']
  store?: SessionStore
  pool?: AccountPoolManager
}): string | undefined {
  const run = opts.activeRun?.(opts.sessionId)
  let conversationId = run?.conversationId ?? undefined
  let accountHome = run?.accountHome
  if (!conversationId && opts.store) {
    let bestUpdated = -1
    const prefix = `${opts.sessionId}:`
    for (const [key, binding] of Object.entries(opts.store.all())) {
      if (key !== opts.sessionId && !key.startsWith(prefix)) continue
      if (!binding?.conversationId) continue
      const ts = binding.updatedAt ?? 0
      if (ts >= bestUpdated) {
        bestUpdated = ts
        conversationId = binding.conversationId
        if (key.startsWith(prefix)) {
          const accId = key.slice(prefix.length)
          accountHome = opts.pool?.getAccount(accId)?.dir
        }
      }
    }
  }
  if (!conversationId) return undefined
  const brainDir = findBrainDir(conversationId, accountHome)
  if (!brainDir) return undefined
  const candidate = join(brainDir, '.system_generated', 'logs', 'transcript.jsonl')
  return existsSync(candidate) ? candidate : undefined
}

export function resolveBtwContextSnapshot(opts: {
  cfg: () => PluginConfig
  sessions: () => { get(id: unknown): unknown } | undefined
  sessionWorkspace?: (sessionId: string) => string | undefined
  activeRun: CommandDeps['activeRun']
  store?: SessionStore
  pool?: AccountPoolManager
  sessionId: string
}): BtwContextSnapshot {
  const session = opts.sessions()?.get(opts.sessionId) as SessionLike | undefined
  const liveCwd = opts.sessionId ? opts.sessionWorkspace?.(opts.sessionId) : undefined
  const cwd = resolveDirectoryChain([liveCwd, session?.header?.cwd, opts.cfg().workspaceRoot]) ?? process.cwd()
  const transcriptPath = resolveMainTranscriptPath({
    sessionId: opts.sessionId,
    activeRun: opts.activeRun,
    ...(opts.store !== undefined ? { store: opts.store } : {}),
    ...(opts.pool !== undefined ? { pool: opts.pool } : {}),
  })
  return {
    workspaceRoot: cwd,
    historyText: extractRecentHistory(session),
    liveProgress: extractLiveRunProgress({ cfg: opts.cfg, activeRun: opts.activeRun } as CommandDeps, opts.sessionId),
    ...(transcriptPath !== undefined ? { transcriptPath } : {}),
  }
}

export function createBtwServiceForHost(opts: {
  cfg: () => PluginConfig
  bin: () => string | null
  pool: AccountPoolManager
  geminiKeys?: GeminiKeyPoolManager
  catalog: ModelCatalog
  semaphore: Semaphore
  log: (msg: string) => void
  effortUnsupported: () => readonly string[]
  onEffortUnsupported: (model: string) => void
  sessions: () => { get(id: unknown): unknown } | undefined
  sessionWorkspace?: (sessionId: string) => string | undefined
  activeRun: CommandDeps['activeRun']
  store?: SessionStore
  agyVersion?: () => string | null
  resolveAgyVersion?: () => Promise<string | null>
}): BtwService {
  return new BtwService({
    cfg: opts.cfg,
    catalog: () => opts.catalog,
    resolveContext: (sessionId) => resolveBtwContextSnapshot({
      cfg: opts.cfg,
      sessions: opts.sessions,
      ...(opts.sessionWorkspace ? { sessionWorkspace: opts.sessionWorkspace } : {}),
      activeRun: opts.activeRun,
      ...(opts.store !== undefined ? { store: opts.store } : {}),
      pool: opts.pool,
      sessionId,
    }),
    runOnce: (req) => runAgyOnce({
      cfg: opts.cfg,
      bin: opts.bin,
      pool: () => opts.pool,
      ...(opts.geminiKeys === undefined ? {} : { geminiKeys: () => opts.geminiKeys }),
      ...(opts.agyVersion === undefined ? {} : { agyVersion: opts.agyVersion }),
      ...(opts.resolveAgyVersion === undefined ? {} : { resolveAgyVersion: opts.resolveAgyVersion }),
      acquire: (sig) => opts.semaphore.acquire(sig),
      log: opts.log,
      effortUnsupported: opts.effortUnsupported,
      onEffortUnsupported: opts.onEffortUnsupported,
    }, req),
  })
}

const FORCED_PLAN_TTL_MS = 5 * 60_000

/** Tracks one-shot `/aplan` read-only permissions per session without leaking into later turns. */
export function createForcedPlanGuard(now: () => number = Date.now): {
  arm: (sessionId: string) => void
  consume: (sessionId: string) => boolean
  clear: (sessionId: string) => void
} {
  const armed = new Map<string, number>()
  return {
    arm: (sessionId: string): void => {
      if (sessionId !== '') armed.set(sessionId, now())
    },
    consume: (sessionId: string): boolean => {
      const ts = armed.get(sessionId)
      if (ts === undefined) return false
      armed.delete(sessionId)
      return now() - ts <= FORCED_PLAN_TTL_MS
    },
    clear: (sessionId: string): void => {
      if (sessionId !== '') armed.delete(sessionId)
    },
  }
}
