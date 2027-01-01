// EventMapper: normalized agy events -> DSH StreamChunk protocol (spec
// section 3.3). Contract obligations honored here: usage precedes finish
// and nothing follows it; one content block open at a time; repeated step
// updates grow text by suffix-delta so both snapshot and delta payload
// styles stream correctly.
//
// v0.3 native tool mirroring: a COMPLETED agy tool step cuts the span —
// the mapper emits a tool-call block addressed to the registered agy_tool
// mirror and finishes with reason "tool-calls". DSH's agent loop then
// dispatches the mirror, records real tool/call + tool/result session
// events, and renders the activity with its native tool-card UI. The
// mirror returns instantly with the output agy already recorded, and the
// adapter's next span (a new stream() call) resumes from the message-
// derived cursor. Text/reasoning streaming and the result envelope behave
// as before; thinking-only turns stay token-annotated because agy print
// mode never streams the thoughts themselves.
import type { LlmFailure, StreamChunk } from '@deepseek-ai/dsh-llm'
import { appendCapped, StreamHistory } from '../../common/stream-cap.ts'
import { isAgyFailureBanner, isAgyQuotaBannerLine, isNonConsumableResultError, type AgyEvent, type RawUsage } from '../../common/types.ts'
import { type CompactionNotice, renderCompactionMarker } from '../../common/compaction.ts'
import { buildGoalCompleteToolCallBlock, buildPlanExitToolCallBlock, hasGoalCompleteMarker, type GoalContext, type HostToolSupport } from '../dsh-goal.ts'
import { askSynthesisChunks, trailingAskQuestions, type AskStepLike } from '../dsh-ask.ts'
import { composeThinkingText } from './thoughts.ts'
import { sanitizeStreamedUrls, splitPendingEmbedFragment, splitPendingMarkdownLink, splitPendingWarn, stripQuotaBannerLines, suffixDelta } from './text.ts'
import { clearPendingFragments, StreamUrlBreakerPool, type PendingFragmentState } from './stream-url-circuit-breaker.ts'
import { formatAssistantText } from './text-format.ts'
import { buildToolCallBlock } from './tool-block.ts'
import { usageFromRaw } from './usage.ts'
import type { ToolCallState } from './tool-calls.ts'
import { formatRunningToolFallback } from './running-tool-fallback.ts'


export interface EventMapperOptions {
  /** Run whose event indices mint mirror callIds. */
  runId: string
  /** Cut spans on completed tool steps (main turns). False for auxiliary calls. */
  cutOnTool: boolean
  /**
   * Dynamic liveness check evaluated right before cutting a tool span.
   * When provided and returning false (e.g. plugin disposing or `agy_tool`
   * unregistered/restricted mid-span), the mapper suppresses tool-call cuts
   * so DSH never fails with `Error: unknown tool "agy_tool"`.
   */
  canCutOnTool?: () => boolean
  /** Whether an earlier span of this run already streamed assistant text. */
  initialSawText?: boolean
  /**
   * True if DSH is in Code Mode (options.tools has 'run_code').
   * False if DSH is in Native / Standard Mode (options.tools has 'agy_tool' or standard tools).
   */
  useCodeWrapper?: boolean
  /**
   * Shared per-run usage tracker (lives on the recording, spans share it).
   * Step usage is per-call (current context); the result envelope is
   * conversation-cumulative and must never reach DSH's token meter.
   */
  usage?: {
    noteStepUsage(raw: RawUsage, stepKey?: string): void
    finalUsage(resultRaw: RawUsage): RawUsage
    consumeSpanUsage?(resultRaw?: RawUsage): RawUsage | null
    zeroDeltaUsageForCut?(): RawUsage | null
  }
  /**
   * Resolve FULL tool args for a recorded step from the agy conversation DB
   * (stream args are stripped by agy's filterToolParameters). Called when the
   * mapper cuts a tool span; resolved args are stored back on the recording so
   * the mirror's enrichArgs/execute see the same full payload.
   */
  fullArgsAt?: (eventIndex: number) => Promise<Record<string, unknown> | null>
  /**
   * Synchronously-available full args, keyed by event index. driveSpan
   * pre-resolves these (awaiting fullArgsAt) and hands them to the mapper so
   * the emitted tool-call arguments carry the complete payload without making
   * map() async.
   */
  resolvedFullArgs?: ReadonlyMap<number, Record<string, unknown>>
  /**
   * Synchronously-available thoughts, keyed by event index. driveSpan
   * pre-resolves these from the agy conversation DB so reasoning blocks stream
   * real thought text instead of token-count annotations.
   */
  resolvedThoughts?: ReadonlyMap<number, string>
  /** Base URL for the media route, e.g. http://127.0.0.1:5173/plugins/agy-link/media */
  mediaBaseUrl?: string
  /** Active DSH goal context for the current turn, if running under <goal_round>. */
  goalContext?: GoalContext | null
  /** Live goal re-check at turn end so MCP update_goal transitions are never overwritten. */
  resolveGoalContext?: () => GoalContext | null
  /** Whether the host provides the `update_goal` tool to mark the goal completed. */
  /** How `update_goal` can be reached: `false`, `'direct'`, or `'run_code'` under PTC (issue #233). */
  supportsGoalUpdate?: HostToolSupport
  /** Whether the host provides the `exit_plan_mode` tool for DSH plan mode. */
  supportsPlanExit?: HostToolSupport
  /** How `ask_user_question` can be reached: agy's `ask_question` becomes the native question card (issue #236). */
  supportsAskUser?: HostToolSupport
  /** Compaction notice to emit at the beginning of the turn if history was compacted. */
  compactionNotice?: CompactionNotice
  /** Starting block index (offset past any pre-spawn status notice block). */
  initialBlockIdx?: number
}

export class EventMapper {
  private blockIdx = 0
  private openType: 'text' | 'reasoning' | null = null
  private openAcc = { text: '', truncated: false }
  private readonly emittedByKey = new Map<string, StreamHistory>()
  private readonly announcedTools = new Set<string>()
  private readonly thinkingAnnounced = new Set<string>()
  /**
   * Steps whose banner already streamed WITHOUT prose (issue #43: desktop
   * hosts with no sqlite reader). Separate from `thinkingAnnounced` on
   * purpose: DB prose can resolve AFTER the banner streamed, and marking the
   * step announced there would drop the real text (the exact regression
   * issue #43 fixed). When prose arrives later it is appended WITHOUT the
   * banner and the entry is consumed.
   */
  private readonly bannerOnlyShown = new Set<string>()
  private readonly bannerOnlyIndices = new Map<string, number>()
  private bannerOnlyThinkingEmitted = false
  private sawTextStep: boolean
  private finished = false
  private totalTextOutput = { text: '', truncated: false }
  // `link` holds an unterminated `[label](file:///…)` tail across chunks (issue #202).
  private readonly pending: PendingFragmentState = { warn: '', embed: '', link: '', leadingWs: '' }
  private readonly urlBreakers = new StreamUrlBreakerPool()
  private readonly toolCallStates = new Map<string, ToolCallState>()
  private emittedCompactionNotice = false
  /** The span's last tool step: a trailing `ask_question` becomes the host's question card. */
  private lastToolStep: AskStepLike | null = null

  constructor(private readonly opts: EventMapperOptions) {
    this.sawTextStep = opts.initialSawText === true
    if (opts.initialBlockIdx !== undefined && Number.isSafeInteger(opts.initialBlockIdx) && opts.initialBlockIdx >= 0) {
      this.blockIdx = opts.initialBlockIdx
    }
  }

  /** Whether a terminal finish chunk has been emitted. */
  get isFinished(): boolean {
    return this.finished
  }

  private canCutOnTool(): boolean {
    if (!this.opts.cutOnTool) return false
    return this.opts.canCutOnTool ? this.opts.canCutOnTool() : true
  }

  private *flushPendingWarn(dropQuotaBanner = true): Generator<StreamChunk> {
    if (this.pending.warn === '') return
    const raw = this.pending.warn
    this.pending.warn = ''
    if (dropQuotaBanner && (isAgyQuotaBannerLine(raw) || isAgyFailureBanner(raw))) return
    const text = this.pending.leadingWs + raw
    this.pending.leadingWs = ''
    this.sawTextStep = true
    yield* this.ensureBlock('text')
    const d = this.appendDelta(formatAssistantText(text, this.opts.mediaBaseUrl))
    if (d) yield d
  }

  private *flushPendingEmbed(): Generator<StreamChunk> {
    yield* this.flushPendingWarn(true)
    const breakerTail = this.urlBreakers.flushActive(); this.urlBreakers.clear()
    for (const tail of [this.pending.link + breakerTail, this.pending.embed]) {
      if (tail === '') continue
      const text = this.pending.leadingWs + tail
      this.pending.leadingWs = ''
      this.sawTextStep = true
      yield* this.ensureBlock('text')
      const d = this.appendDelta(formatAssistantText(text, this.opts.mediaBaseUrl))
      if (d) yield d
    }
    clearPendingFragments(this.pending)
  }

  private *resetForSnapshot(stepKey: string): Generator<StreamChunk> {
    if (this.urlBreakers.activeStepKey !== null && this.urlBreakers.activeStepKey !== stepKey) yield* this.flushPendingEmbed()
    else { clearPendingFragments(this.pending); this.urlBreakers.drop(stepKey) }
  }

  private stepDelta(key: string, text: string, fragment = false): string {
    const prev = this.emittedByKey.get(key)
    const delta = fragment || !prev ? text : prev.delta(text, suffixDelta)
    const history = fragment && prev ? prev : new StreamHistory()
    history.append(text)
    this.emittedByKey.set(key, history)
    return delta
  }

  private *emitStepText(stepKey: string, text: string, fragment: boolean, atSpanTextStart: boolean): Generator<StreamChunk> {
    let d: StreamChunk | null = null
    if (fragment) {
      const warnSplit = splitPendingWarn(this.pending.warn + text); this.pending.warn = warnSplit.pending
      const stripped = stripQuotaBannerLines(warnSplit.ready)
      if (stripped !== '' || this.pending.embed !== '') {
        const embedSplit = splitPendingEmbedFragment(this.pending.embed + stripped); this.pending.embed = embedSplit.pending
        const linkSplit = splitPendingMarkdownLink(this.pending.link + this.urlBreakers.feed(stepKey, embedSplit.ready)); this.pending.link = linkSplit.pending
        if (linkSplit.ready !== '') {
          if (atSpanTextStart && linkSplit.ready.trim() === '') {
            if (this.pending.leadingWs.length < 256) this.pending.leadingWs += linkSplit.ready
          } else {
            const rawText = this.pending.leadingWs + linkSplit.ready; this.pending.leadingWs = ''
            this.sawTextStep = true; yield* this.ensureBlock('text')
            const processed = formatAssistantText(rawText, this.opts.mediaBaseUrl)
            d = this.appendDelta(this.stepDelta(stepKey, processed, true))
          }
        }
      }
    } else {
      yield* this.resetForSnapshot(stepKey)
      const cleaned = stripQuotaBannerLines(sanitizeStreamedUrls(text))
      if (cleaned !== '' && !(atSpanTextStart && cleaned.trim() === '')) {
        this.sawTextStep = true; yield* this.ensureBlock('text')
        const processed = formatAssistantText(cleaned, this.opts.mediaBaseUrl)
        d = this.appendDelta(this.stepDelta(stepKey, processed))
      }
    }
    if (d) yield d
  }

  private *ensureBlock(type: 'text' | 'reasoning'): Generator<StreamChunk> {
    if (this.openType === type) return
    if (this.openType === 'text' && type !== 'text') {
      yield* this.flushPendingEmbed()
    }
    const close = this.closeOpen()
    if (close) yield close
    this.openType = type
    yield { type: 'block-start', index: this.blockIdx, blockType: type }
  }

  private closeOpen(): StreamChunk | null {
    if (this.openType === null) return null
    const block =
      this.openType === 'text'
        ? { type: 'text' as const, text: this.openAcc.text }
        : { type: 'reasoning' as const, text: this.openAcc.text }
    const chunk: StreamChunk = { type: 'block-end', index: this.blockIdx, block: block }
    this.blockIdx++
    this.openType = null
    this.openAcc = { text: '', truncated: false }
    return chunk
  }

  private appendDelta(delta: string): StreamChunk | null {
    if (delta === '') return null
    this.openAcc = appendCapped(this.openAcc.text, delta, this.openAcc.truncated)
    const total = this.totalTextOutput
    if (this.openType === 'text') this.totalTextOutput = appendCapped(total.text, delta, total.truncated)
    return this.openType === 'text'
      ? { type: 'text-delta', index: this.blockIdx, text: delta }
      : { type: 'reasoning-delta', index: this.blockIdx, text: delta }
  }

  /**
   * Emit thinking: always retain the [agy · ... tokens] banner.
   * When real thought prose is present, place the banner and thought
   * text on the same initial line so DSH's collapsed summary renders:
   *   [agy · *** tokens] [Chain-of-Thought body]
   *
   * With `allowBannerOnly` the bare banner is emitted when the DB prose never
   * arrived (desktop hosts without any sqlite reader, issue #43): the user
   * then at least SEES that a thinking turn happened and how large it was —
   * previously high-effort turns rendered nothing at all.
   */
  private *emitThinking(stepKey: string, absIndex: number, thoughtTokens: number, allowBannerOnly = false): Generator<StreamChunk> {
    const text = this.opts.resolvedThoughts?.get(absIndex)
    const hasText = text !== undefined && text.trim() !== ''
    if (!hasText && !allowBannerOnly) return

    // A banner-only chip already streamed for this step: continue with the
    // prose alone instead of printing the banner twice.
    const bannerAlreadyShown = this.bannerOnlyShown.has(stepKey)
    // Consume the flag only when prose is present — the banner-only emission
    // itself must keep it set for the later prose append.
    if (hasText) {
      this.bannerOnlyShown.delete(stepKey)
      this.bannerOnlyIndices.delete(stepKey)
    } else {
      this.bannerOnlyIndices.set(stepKey, absIndex)
    }

    yield* this.ensureBlock('reasoning')
    const d = this.appendDelta(composeThinkingText(thoughtTokens, text, bannerAlreadyShown))
    if (d) yield d
  }

  /**
   * Flush any thinking prose that resolved in the DB after its banner-only
   * placeholder already streamed (e.g. tool-heavy steps where thoughts resolved
   * during tool execution).
   */
  private *flushBannerOnlyThoughts(): Generator<StreamChunk> {
    if (this.bannerOnlyShown.size === 0) return
    for (const [stepKey, absIdx] of Array.from(this.bannerOnlyIndices.entries())) {
      if (!this.bannerOnlyShown.has(stepKey)) continue
      const text = this.opts.resolvedThoughts?.get(absIdx)
      if (text !== undefined && text.trim() !== '') {
        yield* this.emitThinking(stepKey, absIdx, 0)
        this.bannerOnlyIndices.delete(stepKey)
      }
    }
  }

  private *emitCompactionNoticeIfPending(): Generator<StreamChunk> {
    if (this.opts.compactionNotice && !this.emittedCompactionNotice) {
      this.emittedCompactionNotice = true
      yield* this.ensureBlock('text')
      const marker = renderCompactionMarker(this.opts.compactionNotice)
      const d = this.appendDelta(marker)
      if (d) yield d
      const close = this.closeOpen()
      if (close) yield close
    }
  }

  private *mapTextStep(ev: Extract<AgyEvent, { kind: 'step' }>, absIndex: number): Generator<StreamChunk> {
    const thoughtTokens = ev.usage?.thinking_tokens ?? 0
    const stepTextEmitted = !!this.emittedByKey.get(ev.stepKey)?.length
    const dbThought = this.opts.resolvedThoughts?.get(absIndex)
    const hasRealThought = dbThought !== undefined && dbThought.trim() !== ''
    if (hasRealThought && !stepTextEmitted && !this.thinkingAnnounced.has(ev.stepKey)) {
      this.thinkingAnnounced.add(ev.stepKey)
      yield* this.emitThinking(ev.stepKey, absIndex, thoughtTokens)
    }
    const deferred = hasRealThought && stepTextEmitted && !this.thinkingAnnounced.has(ev.stepKey)
    if (ev.text === '' && !ev.fragment) {
      if (deferred) {
        this.thinkingAnnounced.add(ev.stepKey)
        yield* this.emitThinking(ev.stepKey, absIndex, thoughtTokens)
      } else if (!this.sawTextStep && thoughtTokens > 0 && !this.thinkingAnnounced.has(ev.stepKey)) {
        this.bannerOnlyShown.add(ev.stepKey)
        yield* this.emitThinking(ev.stepKey, absIndex, thoughtTokens, true)
      }
      return
    }
    if (!hasRealThought && !this.sawTextStep && thoughtTokens > 0 && !this.thinkingAnnounced.has(ev.stepKey)) {
      this.bannerOnlyShown.add(ev.stepKey)
      yield* this.emitThinking(ev.stepKey, absIndex, thoughtTokens, true)
    }
    const atSpanTextStart = this.openType !== 'text' && this.totalTextOutput.text === ''
    yield* this.emitStepText(ev.stepKey, ev.text, ev.fragment === true, atSpanTextStart)
    if (deferred) {
      this.thinkingAnnounced.add(ev.stepKey)
      yield* this.emitThinking(ev.stepKey, absIndex, thoughtTokens)
    }
  }

  private *mapReasoningOrSubagentStep(ev: Extract<AgyEvent, { kind: 'step' }>, absIndex: number): Generator<StreamChunk> {
    if (ev.stepKind === 'subagent' && ev.text.startsWith('[后台任务 · ')) return
    yield* this.ensureBlock('reasoning')
    if (ev.stepKind === 'thinking') {
      const dbThought = this.opts.resolvedThoughts?.get(absIndex)
      const delta = dbThought && dbThought.trim() !== ''
        ? this.stepDelta(ev.stepKey, dbThought)
        : this.stepDelta(ev.stepKey, ev.text, ev.fragment)
      const d = this.appendDelta(delta)
      if (d) yield d
      return
    }
    const banner = !this.emittedByKey.get(ev.stepKey)?.length && !ev.text.startsWith('[') ? '[agy subagent] ' : ''
    const d = this.appendDelta(banner + this.stepDelta(ev.stepKey, ev.text))
    if (d) yield d
  }

  private *mapToolStep(ev: Extract<AgyEvent, { kind: 'step' }>, absIndex: number): Generator<StreamChunk> {
    const tool = ev.tool
    if (!tool) return
    this.lastToolStep = ev
    const isCompleted = ev.state === 'DONE' || ev.state === 'ERROR' || ev.state === 'CANCELED' || ev.state === 'CANCELLED' || ev.state === 'RUNNING'
      || (ev.state === undefined && (tool.output !== undefined || tool.error !== undefined))
    if (!isCompleted) return
    if (ev.state === 'RUNNING' && (tool.output === undefined || tool.output === '')) {
      tool.output = ev.text !== '' ? ev.text : formatRunningToolFallback(tool.name, tool.args)
    }
    if (this.announcedTools.has(ev.stepKey)) return
    this.announcedTools.add(ev.stepKey)
    if (this.opts.supportsAskUser && trailingAskQuestions(ev) !== null) return
    if (!this.canCutOnTool()) return
    yield* this.flushBannerOnlyThoughts()
    yield* this.flushPendingEmbed()
    const close = this.closeOpen()
    if (close) yield close
    const block = buildToolCallBlock({
      runId: this.opts.runId, absIndex, toolName: tool.name, args: tool.args,
      resolvedFullArgs: this.opts.resolvedFullArgs?.get(absIndex),
      useCodeWrapper: this.opts.useCodeWrapper === true, blockIdx: this.blockIdx, toolCallStates: this.toolCallStates,
      finalUsage: () => (this.opts.usage?.consumeSpanUsage ? this.opts.usage.consumeSpanUsage() : this.opts.usage?.finalUsage({})),
      zeroDeltaUsage: () => this.opts.usage?.zeroDeltaUsageForCut?.(),
    })
    for (const ch of block.chunks) yield ch
    this.blockIdx = block.nextBlockIdx
    this.finished = true
  }

  private *mapResultEvent(ev: Extract<AgyEvent, { kind: 'result' }>): Generator<StreamChunk> {
    if (isNonConsumableResultError(ev.ok, ev.error, ev.response)) return
    yield* this.flushBannerOnlyThoughts()
    yield* this.flushPendingEmbed()
    if (!ev.ok) {
      if (ev.response === '') return
      if (!this.sawTextStep) {
        yield* this.ensureBlock('text')
        const d = this.appendDelta(formatAssistantText(sanitizeStreamedUrls(ev.response), this.opts.mediaBaseUrl))
        if (d) yield d
      }
      if (ev.error !== undefined && ev.error !== '') {
        yield* this.ensureBlock('reasoning')
        const d = this.appendDelta('[agy finished with error] ' + ev.error + '\n')
        if (d) yield d
      }
    } else if (!this.sawTextStep && ev.response !== '') {
      yield* this.ensureBlock('text')
      const d = this.appendDelta(formatAssistantText(sanitizeStreamedUrls(ev.response), this.opts.mediaBaseUrl))
      if (d) yield d
    }
    const close = this.closeOpen()
    if (close) yield close
    const resultUsage = this.opts.usage?.consumeSpanUsage
      ? this.opts.usage.consumeSpanUsage(ev.usage)
      : (this.opts.usage?.finalUsage(ev.usage) ?? ev.usage)
    if (resultUsage !== null && resultUsage !== undefined && Object.keys(resultUsage).length > 0) {
      yield { type: 'usage', usage: usageFromRaw(resultUsage) }
    }
    const replay = ev.conversationId !== '' ? { replayState: { response: { conversationId: ev.conversationId } } } : {}
    const ask = askSynthesisChunks(this.opts.supportsAskUser, this.lastToolStep, this.blockIdx)
    if (ask !== null) {
      for (const ch of ask) yield ch
      this.blockIdx++
      yield { type: 'finish', reason: { kind: 'tool-calls' }, ...replay }
      this.finished = true
      return
    }
    const activeGoal = this.opts.goalContext?.goalId
      ? (this.opts.resolveGoalContext ? this.opts.resolveGoalContext() : this.opts.goalContext)
      : null
    // Never auto-complete a failed turn or a round that left work for the next
    // goal round (issue #476). agy is told the standalone marker protocol in
    // the <goal_round> prompt tail (GOAL_ROUND_COMPLETION_HINT); DSH's round
    // driver resumes automatically on finish(stop) while the goal stays active.
    if (
      ev.ok
      && this.opts.supportsGoalUpdate
      && activeGoal?.goalId
      && (hasGoalCompleteMarker(ev.response) || hasGoalCompleteMarker(this.totalTextOutput.text))
    ) {
      for (const ch of buildGoalCompleteToolCallBlock(activeGoal, this.blockIdx, this.opts.supportsGoalUpdate === 'run_code' ? 'run_code' : 'direct')) yield ch
      this.blockIdx++
      yield { type: 'finish', reason: { kind: 'tool-calls' }, ...replay }
      this.finished = true
      return
    }
    if (this.opts.supportsPlanExit && this.totalTextOutput.text.trim() !== '') {
      for (const ch of buildPlanExitToolCallBlock(this.totalTextOutput.text, this.blockIdx, this.opts.supportsPlanExit === 'run_code' ? 'run_code' : 'direct')) yield ch
      this.blockIdx++
      yield { type: 'finish', reason: { kind: 'tool-calls' }, ...replay }
      this.finished = true
      return
    }
    yield { type: 'finish', reason: { kind: 'stop' }, ...replay }
    this.finished = true
  }

  *map(ev: AgyEvent, absIndex: number): Generator<StreamChunk> {
    if (this.finished || ev.kind === 'init' || ev.kind === 'garbage') return
    yield* this.emitCompactionNoticeIfPending()
    yield* this.flushBannerOnlyThoughts()
    if (ev.kind === 'step') {
      if (ev.usage) this.opts.usage?.noteStepUsage(ev.usage, ev.stepKey)
      if (ev.stepKind === 'text') return yield* this.mapTextStep(ev, absIndex)
      if (ev.stepKind === 'thinking' || ev.stepKind === 'subagent') return yield* this.mapReasoningOrSubagentStep(ev, absIndex)
      if (ev.stepKind === 'tool' && ev.tool) return yield* this.mapToolStep(ev, absIndex)
      return
    }
    yield* this.mapResultEvent(ev)
  }

  /**
   * Terminal error/abort: close what is open and finish with the failure.
   *
   * The usage sample is the last per-call context size when agy reported one,
   * NOT a hard-coded 0/0: DSH's token meter treats the last sample as current
   * context occupancy, so a failed turn used to reset the meter and could fire
   * a bogus compaction a step later.
   */
  *emitFailure(
    kind: 'error' | 'aborted',
    code: string,
    message: string,
    /**
     * Provider-requested retry delay (ms). Only transport failures state one:
     * the generic 2s-doubling schedule cannot outlast an egress outage, and the
     * retry plugin honours this value verbatim (up to the policy's maxDelayMs).
     */
    retryAfterMs?: number,
  ): Generator<StreamChunk> {
    if (this.finished) return
    yield* this.flushPendingEmbed()
    const close = this.closeOpen()
    if (close) yield close
    // Prefer the unconsumed span sample (#161 multi-cut accounting); fall back
    // to the result envelope's own usage (#158). No sample means no measurement,
    // not zero tokens: emitting 0/0 would reset the context meter on a failed turn.
    const tracked = this.opts.usage?.consumeSpanUsage
      ? this.opts.usage.consumeSpanUsage()
      : this.opts.usage?.finalUsage({})
    if (tracked !== null && tracked !== undefined && Object.keys(tracked).length > 0) {      yield { type: 'usage', usage: usageFromRaw(tracked) }
    }
    const failure: LlmFailure = {
      message,
      code,
      ...(retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? { providerRetryAfterMs: Math.trunc(retryAfterMs) }
        : {}),
    }
    yield {
      type: 'finish',
      reason: kind === 'error' ? { kind: 'error', failure } : { kind: 'aborted', failure },
    };
    this.finished = true
  }
}
