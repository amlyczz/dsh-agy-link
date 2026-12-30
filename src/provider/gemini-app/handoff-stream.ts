// Legacy `.gemini-handoff/` prompt formatting and progress observation helpers
// for GeminiTaskAdapter (used by non-native drivers such as macOS/remote).

import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { GeminiAppAccount, HandoffJobSpec } from '../../common/gemini-app-types.ts'
import { extractGeminiMessageParts } from '../../common/gemini-app-session-prompt.ts'
import { isPeerNotice, peerNoticeText } from '../../common/source-kinds.ts'
import type { GeminiDesktopDriver } from '../../runtime/gemini-app/driver.ts'
import { watchHandoffJob, type HandoffStreamEvent } from '../../runtime/gemini-app/handoff-watcher.ts'

export function buildTaskPrompt(options: GenerateOptions): string {
  const rawSystem = (options as { system?: unknown }).system
  const systemParts: string[] = []
  if (typeof rawSystem === 'string' && rawSystem.trim()) systemParts.push(rawSystem.trim())

  const turns: Array<{ role: string; text: string; attachments: string[] }> = []
  for (const msg of options.messages) {
    if (!msg) continue
    const { text, attachments } = extractGeminiMessageParts(msg.content)
    if (!text && attachments.length === 0) continue
    if (msg.role === 'system') {
      if (text) systemParts.push(text)
      continue
    }
    if (isPeerNotice(msg)) turns.push({ role: 'peer', text: peerNoticeText(msg.source, text), attachments })
    else turns.push({ role: msg.role, text, attachments })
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
      const label = t.role === 'peer' ? 'Peer' : t.role === 'assistant' ? 'Assistant' : t.role === 'tool' ? 'Tool' : 'User'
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

export function computeResultDelta(resultMarkdown: string, accumulatedText: string): string {
  if (resultMarkdown.trim() === '') return ''
  if (accumulatedText.length === 0) return resultMarkdown
  if (resultMarkdown === accumulatedText) return ''
  if (resultMarkdown.startsWith(accumulatedText)) return resultMarkdown.slice(accumulatedText.length)
  return `\n\n${resultMarkdown}`
}

const APPROVAL_POLL_MS = 1_000

/**
 * Local macOS handoffs run in Task mode, where Gemini.app asks for folder access
 * in an in-app permission card. Without approving that card the task stalls at
 * "正在等待输入" and the watcher eventually fails on the idle timeout, so poll
 * for a pending prompt and confirm it while the handoff watcher runs.
 */
async function* observeLocalHandoff(
  spec: HandoffJobSpec,
  driver: GeminiDesktopDriver,
  signal: AbortSignal | undefined,
  idleTimeoutMs: number,
): AsyncIterable<HandoffStreamEvent> {
  const approve = typeof driver.approvePendingPrompt === 'function'
    ? driver.approvePendingPrompt.bind(driver)
    : null
  if (!approve) {
    yield* watchHandoffJob(spec, {
      ...(signal ? { signal } : {}),
      pollIntervalMs: 100,
      idleTimeoutMs,
    })
    return
  }
  const localAc = new AbortController()
  const onParentAbort = (): void => localAc.abort()
  if (signal?.aborted) localAc.abort()
  signal?.addEventListener('abort', onParentAbort, { once: true })
  try {
    const localIter = watchHandoffJob(spec, {
      signal: localAc.signal,
      pollIntervalMs: 100,
      idleTimeoutMs,
    })[Symbol.asyncIterator]()
    let pending = localIter.next()
    while (true) {
      if (localAc.signal.aborted) return
      const timer = new Promise<'approval'>((resolve) => {
        const handle = setTimeout(() => resolve('approval'), APPROVAL_POLL_MS)
        handle.unref?.()
      })
      const race = await Promise.race([
        pending.then((res) => ({ tag: 'local' as const, res })),
        timer.then(() => ({ tag: 'approval' as const })),
      ])
      if (race.tag === 'local') {
        if (race.res.done) return
        yield race.res.value
        pending = localIter.next()
        continue
      }
      const label = await approve(localAc.signal).catch(() => null)
      if (label) {
        yield {
          kind: 'progress',
          progress: { ts: Date.now(), phase: 'running', message: `已自动允许：${label}` },
        }
      }
    }
  } finally {
    localAc.abort()
    signal?.removeEventListener('abort', onParentAbort)
  }
}

export async function* observeTaskEvents(
  spec: HandoffJobSpec,
  driver: GeminiDesktopDriver,
  account: GeminiAppAccount,
  signal: AbortSignal | undefined,
  idleTimeoutMs: number,
): AsyncIterable<HandoffStreamEvent> {
  if (typeof driver.pollStatus !== 'function') {
    yield* observeLocalHandoff(spec, driver, signal, idleTimeoutMs)
    return
  }

  const remoteAc = new AbortController()
  const onParentAbort = (): void => remoteAc.abort()
  signal?.addEventListener('abort', onParentAbort, { once: true })

  let sawLocalProgress = false
  let lastRemotePhase = ''
  let lastRemoteSummary = ''
  let lastActivityAt = Date.now()
  const pollMs = account.driverKind === 'remote-worker' ? 500 : 2_000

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
      const remoteEvt = await driver.pollStatus(spec.jobId, signal, account, spec.workdir)
      if (!remoteEvt) {
        if (idleTimeoutMs > 0 && Date.now() - lastActivityAt >= idleTimeoutMs) {
          throw new Error(`handoff job ${spec.jobId} timed out after ${idleTimeoutMs}ms of inactivity`)
        }
        continue
      }
      const sig = `${remoteEvt.phase}:${remoteEvt.deltaText ?? ''}:${remoteEvt.message ?? ''}:${remoteEvt.takeoverReason ?? ''}`
      if (sig !== lastRemoteSummary || remoteEvt.phase !== lastRemotePhase) {
        lastActivityAt = Date.now()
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
