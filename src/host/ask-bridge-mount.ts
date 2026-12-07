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
  try {
    const svc = ctx.get('userQuestions' as never) as UserQuestionsServiceLike | undefined
    if (svc && typeof svc.ask === 'function') return svc
  } catch {
    // Service not mounted in this composition
  }
  const direct = (ctx as unknown as { userQuestions?: UserQuestionsServiceLike }).userQuestions
  return direct && typeof direct.ask === 'function' ? direct : undefined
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
