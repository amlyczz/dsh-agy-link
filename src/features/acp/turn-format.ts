// Small pure formatting and staging helpers for one ACP turn.
import { readFile } from 'node:fs/promises'
import {
  formatRestrictedStepWarning,
  formatRestrictedSubagentWarning,
  isRestrictedNativeStepTool,
  isRestrictedNativeSubagentTool,
} from '../../common/subagent-policy.ts'
import type { AttemptDeps, AttemptInput } from '../../provider/attempt.ts'
import type { RunRecording } from '../../host/recording.ts'
import type { AcpProcess } from './client.ts'
import { describePermissionRequest, resolvePermissionOutcome } from './protocol.ts'

/**
 * How long we watch a fresh ACP turn for its first event before handing the
 * recording back to the caller. A turn that dies without emitting anything is
 * the signature of a transport that is up but cannot reach Google; waiting for
 * the whole idle budget first would make the CLI fallback feel like a hang.
 */
export const FIRST_OUTPUT_GATE_MS = 20_000

/** First non-empty line of a payload, bounded for a one-line failure message. */
export function firstLine(text: string): string {
  const line = text.split('\n').find((l) => l.trim() !== '')
  return (line ?? text).trim().slice(0, 240)
}

/** Pulse ACP turn idle timers while a bridged `ask_user_question` waits on human input. */
export function bindInteractiveKeepalive(rec: RunRecording, pulse: () => void): () => void {
  let timer: ReturnType<typeof setInterval> | null = null
  const clear = (): void => { if (timer !== null) { clearInterval(timer); timer = null } }
  rec.setInteractiveWait = (active) => {
    clear()
    if (!active) return
    pulse()
    timer = setInterval(pulse, 30_000)
    timer.unref?.()
  }
  return clear
}

/** Merge trimmed, non-empty `--add-dir` / ACP `additionalDirectories` lists without duplicates. */
export function mergeAddDirs(...lists: ReadonlyArray<readonly string[] | undefined>): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const list of lists) {
    if (!list) continue
    for (const raw of list) {
      const s = raw.trim()
      if (s === '' || seen.has(s)) continue
      seen.add(s)
      out.push(s)
    }
  }
  return out
}

/**
 * Wire ACP `session/request_permission` callbacks into DSH's user-approval
 * service when running in interactive modes (`auto` / `accept-edits`), and
 * enforce restricted-tool denial across all modes when `nativeSubagents` is off.
 * Returns a cleanup callback to detach the handlers once the turn ends.
 */
export function bindAcpPermissionBridge(
  proc: Pick<AcpProcess, 'setPermissionHandler' | 'setPermissionDenier'>,
  sid: string,
  input: Pick<AttemptInput, 'permissionMode' | 'sessionKey' | 'signal' | 'isAux' | 'compactionResume'> & { cfg?: Partial<Pick<AttemptInput['cfg'], 'nativeSubagents' | 'nativeUpdateSteps'>> },
  deps: Pick<AttemptDeps, 'requestApproval' | 'hostOwnsMcpApproval' | 'log'>,
  rejections?: Set<string>,
): () => void {
  const cleanups: Array<() => void> = []
  // Combine both tool denials into ONE per-session predicate (permissionDeniers is a single-entry map per sid).
  const denySubagents = input.cfg?.nativeSubagents === false
  const denyUpdateSteps = input.cfg?.nativeUpdateSteps === false
  if (input.compactionResume === true && typeof proc.setPermissionDenier === 'function') {
    cleanups.push(proc.setPermissionDenier(sid, () => true))
  } else if (!input.isAux && (denySubagents || denyUpdateSteps) && typeof proc.setPermissionDenier === 'function') {
    cleanups.push(proc.setPermissionDenier(sid, (toolName) =>
      (denySubagents && isRestrictedNativeSubagentTool(toolName)) || (denyUpdateSteps && isRestrictedNativeStepTool(toolName))))
  }
  if (
    !input.isAux
    && deps.requestApproval
    && (input.permissionMode === 'auto' || input.permissionMode === 'accept-edits')
    && input.sessionKey !== ''
  ) {
    const requestApproval = deps.requestApproval
    cleanups.push(proc.setPermissionHandler(sid, async (params) => {
      const desc = describePermissionRequest(params)
      try {
        // This reply only lets agy forward the request to its session's DSH
        // relay. The host tool executor still validates and authorizes the call.
        const rawName = (params.toolCall as { name?: unknown } | undefined)?.name
        if (typeof rawName === 'string' && desc.callId && !input.signal?.aborted && deps.hostOwnsMcpApproval?.(rawName)) {
          const allowOnce = Array.isArray(params.options) && params.options.find(
            option => option?.kind === 'allow_once' && typeof option.optionId === 'string' && option.optionId !== '',
          )
          if (allowOnce) return { outcome: 'selected', optionId: allowOnce.optionId }
        }
        const outcome = await requestApproval({
          sessionKey: input.sessionKey,
          toolName: desc.toolName,
          ...(desc.callId ? { callId: desc.callId } : {}),
          ...(desc.reason ? { reason: desc.reason } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
        })
        if (outcome === 'allowed-once') return resolvePermissionOutcome(params, 'allow')
        if (outcome === 'rejected') {
          if (desc.callId) rejections?.add(desc.callId)
          return resolvePermissionOutcome(params, 'deny')
        }
        if (outcome === 'cancelled') return { outcome: 'cancelled' }
        // Headless / unavailable: defer to ACP client's synchronous fallback policy.
        return null
      } catch (e) {
        deps.log?.('acp approval bridge error: ' + String(e))
        return resolvePermissionOutcome(params, 'deny')
      }
    }))
  }
  return () => {
    for (const fn of cleanups) fn()
  }
}

/** Record one visible warning if agy emits a restricted native subagent tool call. */
export function maybeWarnRestrictedSubagent(
  toolName: string | undefined,
  rec: Pick<RunRecording, 'append'>,
  alreadyWarned: boolean,
  log?: (msg: string) => void,
): boolean {
  if (alreadyWarned || !toolName || !isRestrictedNativeSubagentTool(toolName)) return alreadyWarned
  const text = formatRestrictedSubagentWarning(toolName)
  rec.append({
    kind: 'step',
    stepKey: 'acp-native-subagent-disabled',
    stepKind: 'subagent',
    text,
    state: 'ERROR',
    raw: { tool: toolName },
  })
  log?.(`acp: ${text}`)
  return true
}

/** Record one visible warning if agy emits native update_steps while `nativeUpdateSteps` is off. */
export function maybeWarnRestrictedStep(
  toolName: string | undefined,
  rec: Pick<RunRecording, 'append'>,
  alreadyWarned: boolean,
  log?: (msg: string) => void,
): boolean {
  if (alreadyWarned || !toolName || !isRestrictedNativeStepTool(toolName)) return alreadyWarned
  const text = formatRestrictedStepWarning(toolName)
  rec.append({
    kind: 'step',
    stepKey: 'acp-native-update-steps-disabled',
    stepKind: 'subagent',
    text,
    state: 'ERROR',
    raw: { tool: toolName },
  })
  log?.(`acp: ${text}`)
  return true
}

/** Compute per-turn idle, long-tool, max-turn, and schedule-release budgets. */
export function resolveAcpPromptBudgets(
  cfg: Pick<AttemptInput['cfg'], 'timeoutMs' | 'longToolIdleMinutes' | 'maxTurnMinutes' | 'backgroundWakeup' | 'scheduleReleaseSeconds'>,
  input: Pick<AttemptInput, 'isAux' | 'isBackgroundAux'>,
): { idleMs: number; longToolIdleMs: number; maxTurnMs: number; scheduleReleaseMs: number } {
  // Align ACP's generation idle floor with the CLI watchdog (15m minimum when
  // configured timeout >= 60s) so large tool-argument generation never trips a
  // premature 600s idle timeout (#183).
  const idleMs = !input.isAux && cfg.timeoutMs >= 60_000 ? Math.max(cfg.timeoutMs, 15 * 60_000) : cfg.timeoutMs
  const longToolIdleMs = input.isBackgroundAux === true ? 0 : (cfg.longToolIdleMinutes > 0 ? cfg.longToolIdleMinutes * 60_000 : 0)
  const maxTurnMs = input.isBackgroundAux === true
    ? Math.min(cfg.timeoutMs > 0 ? cfg.timeoutMs : 180_000, 180_000)
    : (cfg.maxTurnMinutes > 0 ? cfg.maxTurnMinutes * 60_000 : 0)
  // Issue #225: only release for one-shot schedules when backgroundWakeup is on.
  const scheduleReleaseMs = !input.isAux && cfg.backgroundWakeup && cfg.scheduleReleaseSeconds > 0
    ? cfg.scheduleReleaseSeconds * 1000
    : 0
  return { idleMs, longToolIdleMs, maxTurnMs, scheduleReleaseMs }
}

/** Bilingual timeline notice emitted when a turn yields for a one-shot schedule. */
export function formatScheduleReleaseNotice(delayMs: number): { secs: number; text: string } {
  const secs = Math.round(delayMs / 1000)
  return {
    secs,
    text:
      `[定时巡检] 已设置 ${secs}s 后的一次性定时器，本轮提前结束以释放会话（用户消息可立即发送）；到点由后台唤醒自动开启新回合汇报。\n` +
      `[Schedule release] A one-shot timer (${secs}s) is armed and this turn is released so the session is free; the background wakeup opens a new turn when it fires.\n`,
  }
}

/** Read staged image files into ACP inline base64 blocks under `maxBytes`. */
export async function loadInlineAcpImages(
  supported: boolean,
  staged: readonly { path: string; mediaType: string }[] | undefined,
  maxBytes: number,
): Promise<Array<{ data: string; mimeType: string }>> {
  const out: Array<{ data: string; mimeType: string }> = []
  if (!supported || !staged || staged.length === 0) return out
  for (const img of staged) {
    try {
      const buf = await readFile(img.path)
      if (buf.length > 0 && buf.length <= maxBytes) {
        out.push({ data: buf.toString('base64'), mimeType: img.mediaType })
      }
    } catch {
      // keep path-based fallback already in prompt
    }
  }
  return out
}