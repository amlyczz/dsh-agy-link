// DSH Goal & Plan Protocol Bridge (ADR-14)
// Translates Google Antigravity (agy CLI) agent completions into DSH
// goal-state lifecycle transitions (update_goal / exit_plan_mode).
//
// In DSH, /goal runs a multi-round state machine (up to 256 rounds).
// The harness continues driving <goal_round> until the agent explicitly
// marks the goal complete via the `update_goal` tool. Because agy is an
// isolated agent with its own native tools (run_command, view_file, etc.),
// it cannot always call DSH's external host tools directly (default mcpBridge
// is false). Without this bridge, agy would report "Goal achieved" in prose
// and exit, and DSH would drive Round 2, Round 3... up to maxGoalRounds (#233).
// Instead of blindly completing every round (which broke multi-round goals in
// #476), the bridge teaches agy the standalone `<!-- GOAL_COMPLETE -->` marker
// and only synthesizes `update_goal(complete)` on an `ev.ok` turn whose output
// carries that marker on its own line outside code fences.
import type { Message, StreamChunk } from '@deepseek-ai/dsh-llm'
import { isPeerNotice } from '../common/source-kinds.ts'
import { bridgeCall, nextBridgeCallId, type ExcludeUnavailable } from '../runtime/dsh/host-tools.ts'
export { resolveHostToolAccess, sdkDeclaresTool, toToolCallId, type HostToolAccess, type HostToolSupport } from '../runtime/dsh/host-tools.ts'
import { toolCallIdOf } from './continuation.ts'
import { isSyntheticHarnessMessage, isToolResultMessage, textOf } from './prompt-text.ts'

export interface GoalContext {
  goalId?: string
  revision?: number
  round?: number
  maxRounds?: number
  objective?: string
}

/**
 * Standalone HTML-comment marker agy ends a goal-round reply with ONLY when the
 * whole objective is verified complete. HTML comments stay invisible in
 * rendered Markdown and never collide with DSH's user-role `<goal_complete>`
 * wrap-up notice (issue #476).
 */
export const GOAL_COMPLETE_MARKER = '<!-- GOAL_COMPLETE -->'

/** Fixed protocol tail appended to `<goal_round>` turns so agy knows how to complete or yield. */
export const GOAL_ROUND_COMPLETION_HINT =
  '[dsh-agy-link goal bridge] This <goal_round> turn runs inside agy, which may not have DSH\'s `update_goal` tool. ' +
  'Leave the goal ACTIVE whenever work remains or you are reporting partial progress: end your reply normally WITHOUT the completion marker below. ' +
  `Only when the WHOLE objective is verified complete, either call DSH's \`update_goal\` tool (if exposed to you) or end your final reply with the standalone HTML-comment line ${GOAL_COMPLETE_MARKER} (invisible in Markdown). ` +
  'Never emit that marker on a failed, partial, or blocked attempt.'

const GOAL_COMPLETE_LINE_RE = /^[ \t]*<!--[ \t]+GOAL_COMPLETE[ \t]+-->[ \t]*$/

/** True when a standalone `<!-- GOAL_COMPLETE -->` line appears outside fenced code blocks. */
export function hasGoalCompleteMarker(text: string | undefined): boolean {
  if (text === undefined || text === '' || !text.includes('GOAL_COMPLETE')) return false
  let fence: string | null = null
  for (const line of text.split(/\r?\n/)) {
    const fenceMatch = /^[ \t]*(`{3,}|~{3,})/.exec(line)
    if (fenceMatch) {
      const ch = fenceMatch[1]![0]!
      if (fence === null) fence = ch
      else if (fence === ch) fence = null
      continue
    }
    if (fence === null && GOAL_COMPLETE_LINE_RE.test(line)) return true
  }
  return false
}

function parseGoalRoundText(text: string): { goalId?: string; revision?: number; round?: number; maxRounds?: number; objective?: string } | null {
  if (!text.includes('<goal_round>')) return null
  const roundMatch = text.match(/Round:\s*(\d+)(?:\/(\d+))?/)
  const round = roundMatch ? parseInt(roundMatch[1]!, 10) : undefined
  const maxRounds = roundMatch && roundMatch[2] ? parseInt(roundMatch[2]!, 10) : undefined
  const objMatch = text.match(/Objective:\s*(?:"([^"]*)"|'([^']*)'|([^\n]+))/)
  const objective = objMatch ? (objMatch[1] || objMatch[2] || objMatch[3])?.trim() : undefined
  // Never guess an id from loose prose: DSH's round prompt contains the words
  // "goal-tool policy" and the token <goal_round>, so a generic /goal-[A-Za-z0-9_-]+/
  // scan once synthesized update_goal calls against the literal id "goal-tool"
  // (always missing -> CAS failure -> the driver queued round after round). Real
  // DSH goal ids are UUID-shaped ("goal-3fe686a1-0298-4a5a-88dd-670562821182");
  // accept only that shape or an explicit `id:`-prefixed value, and otherwise
  // leave goalId undefined so the host-side sessionGoal fallback supplies the
  // authoritative id.
  const idMatch = text.match(/goal-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/)
    ?? text.match(/\bid:\s*["']?([a-zA-Z0-9_-]+)["']?/)
  const goalId = idMatch ? (idMatch[1] ?? idMatch[0]) : undefined
  return { goalId, round, maxRounds, objective }
}

/**
 * A genuine human instruction (the current turn's task). Goal-round prompts
 * (`source.kind === 'goal'`), tool results, and harness metadata are not human instructions.
 */
function isGenuineHumanMessage(m: Message): boolean {
  if (m.role !== 'user') return false
  const src = (m as unknown as { source?: { kind?: string } }).source
  if (src && typeof src === 'object' && src.kind === 'goal') return false
  if (isToolResultMessage(m)) return false
  if (isSyntheticHarnessMessage(m)) return false
  return textOf(m).trim() !== ''
}

/**
 * Detect whether the incoming request is part of a DSH <goal_round> continuation.
 * Extracts goalId, revision, round, and objective if available.
 *
 * The scan stops at the newest genuine human message: goal markers BEFORE it
 * belong to an earlier (possibly already completed) goal and must not leak into
 * this turn's request.
 */
export function detectGoalContext(messages: readonly Message[]): GoalContext | null {
  let goalId: string | undefined
  let revision: number | undefined
  let round: number | undefined
  let maxRounds: number | undefined
  let objective: string | undefined
  let isGoal = false

  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m) continue
    if (isPeerNotice(m)) break
    const src = (m as unknown as { source?: { kind?: string; goalId?: unknown; revision?: unknown; round?: unknown } }).source
    if (src && typeof src === 'object' && src.kind === 'goal') {
      isGoal = true
      if (!goalId && typeof src.goalId === 'string') goalId = src.goalId
      if (revision === undefined && typeof src.revision === 'number') revision = src.revision
      if (round === undefined && typeof src.round === 'number') round = src.round
    }
    const text = textOf(m)
    if (text.includes('<goal_round>')) {
      isGoal = true
      const parsed = parseGoalRoundText(text)
      if (parsed) {
        if (!goalId && parsed.goalId) goalId = parsed.goalId
        if (revision === undefined && parsed.revision !== undefined) revision = parsed.revision
        if (round === undefined && parsed.round !== undefined) round = parsed.round
        if (maxRounds === undefined && parsed.maxRounds !== undefined) maxRounds = parsed.maxRounds
        if (!objective && parsed.objective) objective = parsed.objective
      }
    }
    // A new human instruction ends the current turn's goal span.
    if (isGenuineHumanMessage(m)) break
  }

  if (isGoal) {
    return {
      goalId,
      revision: revision ?? 1,
      round,
      maxRounds,
      objective,
    }
  }
  return null
}

/** Live, authoritative goal reference from the host's goal service. */
export interface LiveGoalRef {
  goalId: string
  revision: number
}

/**
 * Resolve the goal context that a turn may complete.
 *
 * - `live === null`: the host's goal service says there is no active, armed
 *   goal — never synthesize a completion (this is what prevents stale history
 *   from marking an already-completed goal again).
 * - `live === undefined`: the live goal service is unavailable; fall back to
 *   history detection for that host.
 * - Otherwise the live view supplies the authoritative id/revision, and a
 *   completion is only emitted for a goal round — a direct human turn must not
 *   silently complete an armed goal.
 */
export function resolveGoalContext(
  messages: readonly Message[],
  live: LiveGoalRef | null | undefined,
): GoalContext | null {
  const round = detectGoalContext(messages)
  if (live === null) return null
  if (live === undefined) return round
  if (round === null) return null
  return { goalId: live.goalId, revision: live.revision }
}

/** Find the newest non-harness-metadata message in the trailing span. */
export function trailingNonSyntheticMessage(messages: readonly Message[]): Message | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m) continue
    if (m.role === 'user' && isSyntheticHarnessMessage(m)) continue
    return m
  }
  return undefined
}

/**
 * Detect whether DSH is in Plan Mode.
 *
 * DSH (`@deepseek-ai/dsh-plan-mode`) exposes `ctx.planMode` on the host AND
 * injects the `plan:policy` section ("You are in plan mode...") into
 * `options.system` (NOT `messages`). We also support the current-turn message
 * signal for tests / older hosts, while still honoring a decisive rejection
 * (`exit_plan_mode is only available in plan mode`) or an approved
 * `exit_plan_mode` result in the trailing span.
 */
export function isPlanMode(
  messages: readonly Message[],
  systemPrompt?: string,
  livePlanMode?: boolean,
): boolean {
  const trailing = trailingNonSyntheticMessage(messages)
  if (trailing && !isPeerNotice(trailing)) {
    const text = textOf(trailing)
    // DSH rejecting a synthesized exit_plan_mode is DECISIVE: whatever the
    // history or prompt says, this session is not planning (issue #136).
    if (/exit_plan_mode is only available in plan mode/i.test(text)) return false
    // An approved exit_plan_mode result means plan mode just exited so the
    // next step must execute the plan in the user's configured mode.
    const callId = toolCallIdOf(trailing)
    if (callId !== null && callId.startsWith('agytc-bridge-plan-') && isPlanApprovedResult(text)) {
      return false
    }
  }

  if (livePlanMode !== undefined) return livePlanMode

  if (typeof systemPrompt === 'string' && systemPrompt.includes('You are in plan mode')) {
    return true
  }

  const last = messages[messages.length - 1]
  if (!last || isPeerNotice(last)) return false
  if (last.role !== 'user' && last.role !== 'system') return false
  return textOf(last).includes('You are in plan mode')
}

function isPlanApprovedResult(text: string): boolean {
  return /"approved"\s*:\s*true\b/i.test(text) || /plan approved\b/i.test(text)
}

function isPlanDismissedResult(text: string): boolean {
  return /"approved"\s*:\s*false\b/i.test(text) || /plan review(?: was)? dismissed|dismissed the plan/i.test(text)
}

/**
 * Check if the trailing span represents completion of a bridge-emitted `update_goal` call.
 * This covers both the direct tool-result message and DSH's deferred `<goal_complete>` /
 * `<goal_blocked>` wrap-up notice.
 */
export function isGoalToolContinuation(messages: readonly Message[]): boolean {
  if (messages.length === 0) return false
  const spanStart = Math.max(0, messages.length - 8)
  for (let i = messages.length - 1; i >= spanStart; i--) {
    const m = messages[i]
    if (!m) continue
    if (isPeerNotice(m)) return false
    const callId = toolCallIdOf(m)
    if (callId !== null && callId.startsWith('agytc-bridge-goal-')) {
      return true
    }
    const src = (m as unknown as { source?: { kind?: string } }).source
    if (src && typeof src === 'object' && src.kind === 'tool-goal') {
      return true
    }
    // A `<goal_round>` AFTER the previous completion starts a new goal (a
    // second /goal with no chat message in between): scanning past it matched
    // the previous goal's completion and short-circuited the new goal's first
    // rounds as empty turns (issue #233).
    if (src && typeof src === 'object' && src.kind === 'goal') {
      return false
    }
    const text = textOf(m)
    // Only a user-role message can be DSH's deferred notice; a tool result or an
    // assistant transcript merely *quoting* the marker must not short-circuit.
    if (m.role === 'user' && (text.includes('<goal_complete>') || text.includes('<goal_blocked>'))) {
      return true
    }
    // A genuine user message with no marker ends the scan: the completion hop
    // is over — whatever the user said must be driven normally.
    if (isGenuineHumanMessage(m)) {
      return false
    }
  }
  return false
}

export type PlanToolContinuation = 'none' | 'dismissed' | 'continue'

/**
 * Classify whether the trailing span is a tool result from a bridge-emitted
 * `exit_plan_mode` call:
 * - `'dismissed'`: user cancelled the plan review -> short-circuit cleanly.
 * - `'continue'`: user approved (must carry out the plan) or asked to keep
 *   planning (must revise the plan with feedback) -> drive agy normally.
 * - `'none'`: not a bridge `exit_plan_mode` continuation.
 */
export function classifyPlanToolContinuation(messages: readonly Message[]): PlanToolContinuation {
  const trailing = trailingNonSyntheticMessage(messages)
  if (!trailing || isPeerNotice(trailing)) return 'none'
  const callId = toolCallIdOf(trailing)
  if (callId === null || !callId.startsWith('agytc-bridge-plan-')) return 'none'
  return isPlanDismissedResult(textOf(trailing)) ? 'dismissed' : 'continue'
}

/**
 * Check if the trailing message is the tool result of a bridge-emitted `exit_plan_mode` call.
 */
export function isPlanToolContinuation(messages: readonly Message[]): boolean {
  return classifyPlanToolContinuation(messages) !== 'none'
}

/**
 * Build the synthetic `update_goal` tool-call chunk that marks the goal complete on DSH.
 */
export function buildGoalCompleteToolCallBlock(
  goalContext: GoalContext,
  blockIdx: number,
  access: ExcludeUnavailable = 'direct',
): StreamChunk[] {
  const goalId = goalContext.goalId || 'active-goal'
  const revision = goalContext.revision ?? 1
  const args = { goal_id: goalId, revision, action: 'complete' }
  return [
    { type: 'block-start', index: blockIdx, blockType: 'tool-call' },
    {
      type: 'block-end',
      index: blockIdx,
      block: {
        type: 'tool-call',
        // The prefix is the continuation scan's key in BOTH shapes.
        id: nextBridgeCallId(`agytc-bridge-goal-${goalId}-${revision}`),
        ...bridgeCall('update_goal', args, access, `complete goal ${goalId}`),
      },
    },
  ]
}

/**
 * Build the synthetic `exit_plan_mode` tool-call chunk that presents the generated plan to DSH.
 * DSH's `exit_plan_mode` requires markdown starting with a `#` heading (`/^#\s+\S/`).
 */
export function buildPlanExitToolCallBlock(
  planMarkdown: string,
  blockIdx: number,
  access: ExcludeUnavailable = 'direct',
): StreamChunk[] {
  const trimmed = planMarkdown.trim()
  const plan = trimmed === ''
    ? '# Plan Completed\n\nPlan generated and ready for review.'
    : /^#\s+\S/.test(trimmed)
      ? trimmed
      : `# Implementation Plan\n\n${trimmed}`
  return [
    { type: 'block-start', index: blockIdx, blockType: 'tool-call' },
    {
      type: 'block-end',
      index: blockIdx,
      block: {
        type: 'tool-call',
        id: nextBridgeCallId('agytc-bridge-plan'),
        ...bridgeCall('exit_plan_mode', { plan }, access, 'present the plan for review'),
      },
    },
  ]
}
