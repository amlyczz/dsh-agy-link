// Stable prompt identity for the duplicate/steer bookkeeping.
//
// The adapter prepends (or appends, behind a leading agy slash command) an
// interruption boundary notice after it preempts a live run. That notice is
// transport metadata, NOT part of the request: if it enters the stored
// baseline, the very next harness hop builds the same logical prompt WITHOUT
// the notice, `samePrompt` turns false, and the adapter aborts the live run it
// just started a continuation for. That was the `!samePrompt` session/cancel
// loop in issue #205.
//
// `promptIdentity` is the canonical form used for every comparison;
// `hasNewHumanTask` is the other half of the same decision — a hop with no new
// typed turn must never preempt the run that produced it.
import { extractLeadingAgySlash, formatWithLeadingAgySlash } from './leading-slash.ts'
import { isAgyLinkNoticeSource } from '../common/agy-link-source.ts'
import { isDeclaredUserSource, isPeerNotice, type SourceKindRules } from '../common/source-kinds.ts'
import type { SessionBinding } from '../common/session-binding.ts'
import type { Message } from '@deepseek-ai/dsh-llm'
import {
  utf8Bytes,
  collectMediaRefs,
  isMemorySnapshotMessage,
  isSyntheticHarnessMessage,
  isToolResultMessage,
  textOf,
  type MediaRefLike,
  type UnknownBlock,
} from './prompt-text.ts'

/** The boundary notice injected when a live agy run is preempted by a Stop/replacement steer. */
export const INTERRUPTION_NOTICE =
  '[the previous turn was interrupted before it finished — do not continue or answer that unfinished work; respond only to the newest request below]'

/** The boundary notice injected when a live agy run is preempted by a same-turn follow-up steer. */
export const MID_TURN_STEER_NOTICE =
  '[mid-turn follow-up — the user sent an additional message while your previous steps in this turn were still running; continue addressing all unresolved requests from this turn together, incorporating this latest message]'

function prependOrAppendNotice(notice: string, prompt: string, budget: number): string {
  const slash = extractLeadingAgySlash(prompt)
  const framed = slash ? formatWithLeadingAgySlash(slash, notice) : notice + '\n\n' + prompt
  return utf8Bytes(framed) <= budget ? framed : prompt
}

export function withInterruptionNotice(prompt: string, budget: number): string {
  return prependOrAppendNotice(INTERRUPTION_NOTICE, prompt, budget)
}

export function withMidTurnSteerNotice(prompt: string, budget: number): string {
  return prependOrAppendNotice(MID_TURN_STEER_NOTICE, prompt, budget)
}

/**
 * Canonical prompt identity: the prompt with interruption / steer notices
 * removed and surrounding whitespace collapsed. Deterministic for both sides
 * of a comparison, so a notice-carrying dispatch and its notice-free replay
 * hash to the same string.
 */
export function promptIdentity(prompt: string): string {
  const withoutNotice = prompt
    .split(INTERRUPTION_NOTICE).join('')
    .split(MID_TURN_STEER_NOTICE).join('')
  return withoutNotice.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

function isToolCallAssistantMessage(m: Message): boolean {
  if (m.role !== 'assistant' || !Array.isArray(m.content)) return false
  return (m.content as readonly UnknownBlock[]).some((b) => b?.type === 'tool-call')
}

export function hasMediaRefs(m: Message): boolean {
  const refs: MediaRefLike[] = []
  collectMediaRefs(m, refs)
  return refs.length > 0
}

function isHumanTypedTurnMessage(m: Message, rules?: SourceKindRules): boolean {
  if (m.role !== 'user') return false
  if (isToolResultMessage(m) || isSyntheticHarnessMessage(m, rules) || isMemorySnapshotMessage(m)) return false
  const src = (m as unknown as { source?: { kind?: unknown; form?: unknown } }).source
  const kind = src?.kind
  if (typeof kind === 'string' && kind !== '' && kind !== 'user' && !isDeclaredUserSource(src, rules)) return false
  return textOf(m).trim() !== '' || hasMediaRefs(m)
}

/**
 * Real human messages in the current active turn (after the last completed
 * non-tool-call assistant reply, and at or after `minIndex`). Mid-turn tool-call
 * steps do not close the turn, so an in-turn steer sees both the opening
 * request and every follow-up sent while tools were running.
 */
export function currentTurnHumanMessages(
  messages: readonly Message[],
  minIndex = 0,
  rules?: SourceKindRules,
): Message[] {
  return currentTurnInputs(messages, minIndex, rules).filter(m => !isPeerNotice(m))
}

/** Ordered inputs for delivery, distinct from the list of human requests. */
export function currentTurnInputs(
  messages: readonly Message[],
  minIndex = 0,
  rules?: SourceKindRules,
): Message[] {
  let lastCompletedAssistantIdx = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m !== undefined && m.role === 'assistant' && !isToolCallAssistantMessage(m)) {
      lastCompletedAssistantIdx = i
      break
    }
  }
  const start = Math.max(0, minIndex, lastCompletedAssistantIdx + 1)
  const out: Message[] = []
  for (let i = start; i < messages.length; i++) {
    const m = messages[i]
    if (m !== undefined && (isPeerNotice(m) || isHumanTypedTurnMessage(m, rules))) out.push(m)
  }
  return out
}

/** Non-empty human texts in the current active turn, in chronological order. */
export function currentTurnHumanTexts(
  messages: readonly Message[],
  minIndex = 0,
  rules?: SourceKindRules,
): string[] {
  return currentTurnHumanMessages(messages, minIndex, rules)
    .map((m) => textOf(m))
    .filter((t) => t.trim() !== '')
}

/**
 * True when the current active turn already holds an earlier unresolved
 * input before the newest follow-up (DSH `next-step` steer while the
 * turn is still running, rather than a Stop/replacement of the whole task).
 */
export function hasSameTurnUnresolvedFollowUp(
  messages: readonly Message[],
  binding?: Pick<SessionBinding, 'interrupted' | 'lastMessageCount'>,
  rules?: SourceKindRules,
): boolean {
  if (binding?.interrupted === true) return false
  return currentTurnInputs(messages, 0, rules).length >= 2
}

function findTrailingHumanCandidate(messages: readonly Message[], rules?: SourceKindRules): Message | undefined {
  let lastAssistantIdx = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m !== undefined && m.role === 'assistant') {
      lastAssistantIdx = i
      break
    }
  }
  for (let i = messages.length - 1; i > lastAssistantIdx; i--) {
    const m = messages[i]
    if (m === undefined || m.role !== 'user' || isPeerNotice(m)) continue
    if (isToolResultMessage(m) || isSyntheticHarnessMessage(m, rules) || isMemorySnapshotMessage(m)) continue
    if (textOf(m).trim() !== '') return m
    // An image-only / attachment-only turn is still a human task.
    if (hasMediaRefs(m)) return m
  }
  return undefined
}

/**
 * True when the request carries a REAL human turn after the last assistant
 * reply — the user typed something or attached media.
 *
 * Appending a tool result, a system/developer context refresh, a memory
 * snapshot or any other harness lifecycle message is NOT a steer: aborting the
 * run that is producing that continuation is a self-inflicted cancel loop
 * (issue #205).
 */
export function hasNewHumanTask(messages: readonly Message[], rules?: SourceKindRules): boolean {
  return findTrailingHumanCandidate(messages, rules) !== undefined
}

/**
 * True only when the request starts or resumes from a genuine new human turn
 * (excludes tool continuations, synthetic harness messages, and agy-link
 * background wake notices).
 */
export function isRealHumanTurnStart(messages: readonly Message[]): boolean {
  const m = findTrailingHumanCandidate(messages)
  if (!m) return false
  return !isAgyLinkNoticeSource((m as unknown as { source?: { kind?: unknown; form?: unknown } }).source)
}
