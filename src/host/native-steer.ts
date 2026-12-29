// Hand a mid-turn human follow-up to the live agy run instead of restarting it.
//
// DSH delivers a `next-step` steer as a new stream() call at a step boundary,
// while the agy run that produced that step is still working. Returns false
// whenever the live run cannot take the message as plain text; the caller then
// preempts the run and re-sends the turn as before.
import type { Message } from '@deepseek-ai/dsh-llm'
import type { ManagedAccount } from '../common/pool-types.ts'
import type { SourceKindRules } from '../common/source-kinds.ts'
import { toolCallIdOf } from '../provider/continuation.ts'
import { extractLeadingAgySlash } from '../provider/leading-slash.ts'
import { currentTurnHumanMessages, hasMediaRefs, hasSameTurnUnresolvedFollowUp } from '../provider/prompt-identity.ts'
import { textOf } from '../provider/prompt-text.ts'
import type { PromptPlan } from '../provider/prompt.ts'
import type { RunRecording } from './recording.ts'
import type { SessionBinding } from '../common/session-binding.ts'

/** The follow-up as plain text, or null when it needs the full prompt pipeline. */
export function steerTextOf(
  messages: readonly Message[],
  lastAssistantIdx: number,
  rules?: SourceKindRules,
): string | null {
  const trailing = messages.slice(lastAssistantIdx + 1)
  // DSH, not agy, ran these tools: their results still have to be delivered.
  if (trailing.some((m) => toolCallIdOf(m)?.startsWith('agytc-bridge-'))) return null
  const humans = currentTurnHumanMessages(messages, lastAssistantIdx + 1, rules)
  if (humans.some(hasMediaRefs)) return null
  const texts = humans.map((m) => textOf(m).trim()).filter((t) => t !== '')
  if (texts.length === 0 || texts.some((t) => extractLeadingAgySlash(t))) return null
  return texts.join('\n\n')
}

export async function steerLiveRun(opts: {
  liveRun: RunRecording
  account: ManagedAccount | undefined
  activeModel: string
  plan: PromptPlan
  messages: readonly Message[]
  binding: SessionBinding | undefined
  isAux: boolean
  log: ((msg: string) => void) | undefined
  sourceRules?: SourceKindRules
}): Promise<boolean> {
  const { liveRun, plan, messages, sourceRules } = opts
  if (opts.isAux || liveRun.steer === null || liveRun.lastCutIndex === null || liveRun.hasResult) return false
  if ((liveRun.accountHome ?? '') !== (opts.account?.dir ?? '') || plan.compactionNotice !== undefined) return false
  if (!hasSameTurnUnresolvedFollowUp(messages, opts.binding, sourceRules)) return false
  const text = steerTextOf(messages, plan.lastAssistantIdx, sourceRules)
  if (text === null) return false
  const accepted = await liveRun.steer({ text, messages, activeModel: opts.activeModel })
  opts.log?.(accepted
    ? `acp: steered live agy run ${liveRun.runId} with a mid-turn message`
    : `acp: agy run ${liveRun.runId} did not take the mid-turn message — restarting the turn with it`)
  return accepted
}
