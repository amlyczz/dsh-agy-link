import { optionalService } from './optional-service.ts'
// Reactive Cordis lifecycle wiring for the CLI `-p` `PostToolUse` `ask_question`
// bridge (`ctx.inject(['userQuestions'])`). Kept out of `src/index.ts` so the
// composition root stays well inside its 600-line module budget.

import type { Context } from '@deepseek-ai/cordis'
import type { PluginConfig } from '../common/types.ts'
import type { RunRecording } from './recording.ts'
import { isolatedHomeEnv } from './runner.ts'
import {
  hooksRegistryTargets,
  pruneHooksRegistryTargets,
  registerAskHooksConfig,
  startAskQuestionBridge,
  teardownAskHooksState,
  type AskHooksRegistryState,
  type UserQuestionsServiceLike,
} from './user-questions-bridge.ts'

export interface MountAskBridgeDeps {
  bridgeScript: string
  askState: AskHooksRegistryState
  getConfig: () => PluginConfig
  accountDirs: () => readonly string[]
  resolveAgent: (sessionId: string) => unknown | Promise<unknown>
  activeRun: (sessionId: string) => RunRecording | undefined
  log: (msg: string) => void
}

function resolveSessionRun(
  activeRun: (sessionId: string) => RunRecording | undefined,
  sessionId: string,
): RunRecording | undefined {
  if (sessionId === '') return undefined
  return activeRun(sessionId)
    ?? (sessionId.startsWith('session-') ? activeRun(sessionId.slice('session-'.length)) : activeRun('session-' + sessionId))
}

export function resolveUserQuestionsService(ctx: Context): UserQuestionsServiceLike | undefined {
  const svc = optionalService<UserQuestionsServiceLike>(ctx, 'userQuestions')
  return svc && typeof svc.ask === 'function' ? svc : undefined
}

export function mcpBridgeUserQuestionsOpts(
  ctx: Context,
  opts: {
    getConfig: () => PluginConfig
    resolveAgent: (sessionId: string) => unknown | Promise<unknown>
    activeRun: (sessionId: string) => RunRecording | undefined
  },
) {
  return {
    resolveAgent: opts.resolveAgent,
    userQuestions: () => resolveUserQuestionsService(ctx),
    askQuestionBridge: () => opts.getConfig().enabled && opts.getConfig().askQuestionBridge,
    onInteractiveWait: (sessionId: string, active: boolean) => {
      resolveSessionRun(opts.activeRun, sessionId)?.setInteractiveWait?.(active)
    },
  }
}

export function mountAskQuestionBridge(ctx: Context, deps: MountAskBridgeDeps): { sync: () => void } {
  let disposed = false
  let starting = false

  const targetsFor = (cfg: PluginConfig): string[] =>
    hooksRegistryTargets(cfg, deps.accountDirs(), isolatedHomeEnv)

  const noteInteractiveWait = (sessionId: string, active: boolean): void => {
    resolveSessionRun(deps.activeRun, sessionId)?.setInteractiveWait?.(active)
  }

  const sync = (): void => {
    if (disposed) return
    const cfg = deps.getConfig()
    const uq = resolveUserQuestionsService(ctx)
    const targets = cfg.enabled && uq !== undefined ? targetsFor(cfg) : []
    if (targets.length > 0) pruneHooksRegistryTargets(targets, deps.log)
    const want = cfg.enabled && cfg.askQuestionBridge && uq !== undefined
    if (!want && deps.askState.server !== null) {
      void teardownAskHooksState(deps.askState)
      return
    }
    if (want && deps.askState.server !== null) {
      for (const file of targets) registerAskHooksConfig(deps.askState, file)
      return
    }
    if (want && deps.askState.server === null && !starting) {
      starting = true
      void (async () => {
        try {
          const server = await startAskQuestionBridge({
            bridgeScript: deps.bridgeScript,
            askEnabled: () => deps.getConfig().enabled && deps.getConfig().askQuestionBridge,
            userQuestions: () => resolveUserQuestionsService(ctx),
            resolveAgent: deps.resolveAgent,
            onInteractiveWait: noteInteractiveWait,
            onAskQuestionSettled: (sessionId, info) => {
              resolveSessionRun(deps.activeRun, sessionId)?.recordAnsweredQuestion(info.stepIdx, info.questions, info.output)
            },
            log: deps.log,
          })
          const cur = deps.getConfig()
          if (disposed || !cur.enabled || !cur.askQuestionBridge || !resolveUserQuestionsService(ctx)) {
            await server.close()
            return
          }
          deps.askState.server = server
          for (const file of targetsFor(cur)) registerAskHooksConfig(deps.askState, file)
        } catch (err) {
          await teardownAskHooksState(deps.askState)
          deps.log('ask_question bridge unavailable (' + String(err) + ')')
        } finally {
          starting = false
        }
      })()
    }
  }

  ctx.inject(['userQuestions'], () => {
    sync()
    return () => {
      void teardownAskHooksState(deps.askState)
    }
  })

  // Also support tests/compositions that attach `ctx.userQuestions` directly without Cordis service injection.
  if (resolveUserQuestionsService(ctx) !== undefined) sync()

  ctx.effect(() => () => {
    disposed = true
    void teardownAskHooksState(deps.askState)
  })

  return { sync }
}

const BRIDGE_CALL_PREFIX = 'agy-mcp-'

/**
 * Strip `intent.callId` from bridged `plan-review` requests.
 * DSH looks a plan up in the session log by callId, but reverse-MCP calls are
 * not logged there; without the id DSH falls back to the plan text carried on
 * the review itself. Edited in place because Cordis's waterfall hands every
 * listener the same request object.
 */
export function mountBridgedPlanReviewFix(ctx: Context): void {
  const events = ctx as unknown as {
    on?: (
      event: 'user-questions/request',
      listener: (request: { questions?: unknown }, next: () => unknown) => unknown,
      options?: { prepend?: boolean; global?: boolean },
    ) => unknown
  }
  if (typeof events.on !== 'function') return
  ctx.effect(() => {
    const unlisten = events.on?.(
      'user-questions/request',
      (request, next) => {
        if (Array.isArray(request?.questions)) {
          request.questions = request.questions.map((question: unknown) => {
            if (!question || typeof question !== 'object') return question
            const q = question as Record<string, unknown>
            const intent = q.intent
            if (!intent || typeof intent !== 'object' || Array.isArray(intent)) return question
            const i = intent as Record<string, unknown>
            if (i.kind !== 'plan-review' || typeof i.callId !== 'string' || !i.callId.startsWith(BRIDGE_CALL_PREFIX)) {
              return question
            }
            const { callId: _callId, ...rest } = i
            return { ...q, intent: rest }
          })
        }
        return next()
      },
      { prepend: true, global: true },
    )
    return () => { if (typeof unlisten === 'function') unlisten() }
  })
}
