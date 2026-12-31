// Turn-scoped tracker for non-daemon background tasks, subagents, swarm
// workers/waits, and un-released one-shot timers inside a single ACP turn.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { AgyEvent } from '../../common/types.ts'
import type { ResolvedBackgroundWork } from '../../common/background-types.ts'
import { findBrainDir } from '../../runtime/agy/db/paths.ts'
import { pick, unwrapMcpTool } from '../../provider/mirror/args.ts'
import { createTranscriptCursor, fileSizeOrZero, type TranscriptCursor } from '../subagent/transcript-cursor.ts'
import { isScheduleToolName, scheduleDurationSeconds } from './turn.ts'
import {
  baselineDiskMessages,
  cancelMatchingSchedules as cancelPendingScheduleEntries,
  classifyTranscriptRunningTask,
  expirePendingSchedules,
  extractSubagentIdFromText,
  extractTaskToken,
  hasCronInput,
  isDaemonInput,
  isFailedToolEvent,
  isStillRunningHeartbeat,
  matchesPreHoldResponse,
  normalizeCommandText,
  parseBackgroundHandoff,
  readSubagentDescriptorStates,
  readTaskTail,
  readTranscriptEntries,
  readUnseenBrainMessages,
  reconcileTranscriptSchedule,
  resolveScheduleByToken,
  SERVER_RESTART_RE,
  stringListArg,
  swarmSpawnedNames,
  TASK_COMPLETION_CONTENT_RE,
  TERMINAL_TASK_LOG_RE,
  updateDaemonCommandsFromPlanner,
  type PendingScheduleEntry,
  type TranscriptScheduleMeta,
} from './bg-hold-fs.ts'

const CMD_OR_WORKFLOW_TOOLS = new Set(['run_command', 'bash', 'execute_command', 'ops_bash', 'sh', 'shell', 'run_workflow'])

export interface AcpAsyncHoldTrackerOptions {
  sid: string
  accountHome?: string
  brainDir?: string
  scheduleReleaseArmed?: boolean
  now?: () => number
}

/** Tracks in-turn background tasks, subagents, and swarm waits for one ACP turn. */
export class AcpAsyncHoldTracker {
  private readonly sid: string
  private readonly accountHome: string | undefined
  private readonly explicitBrainDir: string | undefined
  private readonly scheduleReleaseArmed: boolean
  private readonly now: () => number

  private brainDir: string | null = null
  private baselined = false
  private transcriptCursor: TranscriptCursor = createTranscriptCursor(0)
  private readonly seenMessageKeys = new Set<string>()
  private readonly baselineSubagents = new Set<string>()

  private readonly daemonTasks = new Set<string>()
  private readonly daemonStepKeys = new Set<string>()
  private readonly daemonCommands = new Set<string>()
  private lastPlannerAllBgNonHold = false
  private readonly killedTasks = new Set<string>()
  private readonly completedTasks = new Set<string>()
  private readonly pendingTasks = new Set<string>()

  private readonly killedSubagents = new Set<string>()
  private readonly completedSubagents = new Set<string>()
  private readonly pendingSubagents = new Set<string>()

  private readonly pendingSwarmWorkers = new Set<string>()
  private readonly completedSwarmWorkers = new Set<string>()
  private pendingSwarmWait = false
  private completedSwarmWait = false
  private swarmWaitCalledInWave = false

  private readonly openAsyncTools = new Map<string, string>()
  private readonly pendingSchedules = new Map<string, PendingScheduleEntry>()
  private readonly resolvedSchedules = new Set<string>()
  private readonly resolvedScheduleTokens = new Set<string>()
  private readonly transcriptSchedules: TranscriptScheduleMeta[] = []

  private sawSubagentSpawnInTurn = false
  private serverRestarted = false
  private seq = 0
  private lastCompletionSeq = 0
  private lastCompletionAtMs = 0
  private lastPlannerSeq = 0
  private lastFinalPlannerSeq = 0
  private lastPlannerContent = ''
  private holdEntered = false
  private preHoldTextNorm = ''
  private preHoldMatchConsumed = false
  private completedLabels: string[] = []

  constructor(opts: AcpAsyncHoldTrackerOptions) {
    this.sid = opts.sid
    this.accountHome = opts.accountHome
    this.explicitBrainDir = opts.brainDir
    this.scheduleReleaseArmed = opts.scheduleReleaseArmed === true
    this.now = opts.now ?? Date.now
    const dir = this.explicitBrainDir ?? (this.sid !== '' ? findBrainDir(this.sid, this.accountHome) : null)
    if (dir !== null) {
      this.brainDir = dir
      this.baseline(true)
    }
  }

  private baseline(preExisting: boolean): void {
    this.baselined = true
    if (!this.brainDir) return
    const logPath = join(this.brainDir, '.system_generated', 'logs', 'transcript.jsonl')
    this.transcriptCursor = createTranscriptCursor(preExisting ? fileSizeOrZero(logPath) : 0)
    if (!preExisting) return
    baselineDiskMessages(this.brainDir, this.seenMessageKeys)
    for (const id of readSubagentDescriptorStates(this.brainDir).keys()) {
      this.baselineSubagents.add(id)
    }
  }

  private knownSubagentIds(): Set<string> {
    const out = new Set<string>([...this.baselineSubagents, ...this.completedSubagents, ...this.pendingSubagents])
    if (this.brainDir) {
      for (const id of readSubagentDescriptorStates(this.brainDir).keys()) out.add(id)
    }
    return out
  }

  private noteLifecycleTool(
    ev: Extract<AgyEvent, { kind: 'step' }>,
    name: string,
    input: Record<string, unknown>,
    output: string,
    failed: boolean,
    active: boolean,
  ): boolean {
    if (name === 'manage_task') {
      const action = (pick(input, 'Action', 'action') ?? '').toLowerCase()
      const taskToken = extractTaskToken(pick(input, 'TaskId', 'task_id') ?? '')
      if (action === 'kill' && !failed && taskToken) {
        this.killedTasks.add(taskToken); this.pendingTasks.delete(taskToken)
        resolveScheduleByToken(this.pendingSchedules, this.resolvedSchedules, this.resolvedScheduleTokens, taskToken)
      }
      return true
    }
    if (name === 'manage_subagents') {
      if (failed) return true
      const action = (pick(input, 'Action', 'action') ?? '').toLowerCase()
      if (action === 'kill_all') {
        for (const id of this.pendingSubagents) this.killedSubagents.add(id)
        this.pendingSubagents.clear()
      } else if (action === 'kill') {
        for (const id of stringListArg(input, 'ConversationIds', 'conversation_ids', 'conversationIds')) {
          this.pendingSubagents.delete(id); this.killedSubagents.add(id)
        }
      }
      return true
    }
    if (name === 'swarm') {
      if (failed || active) return true
      const action = (pick(input, 'Action', 'action') ?? '').toLowerCase()
      if (action === 'add') {
        this.serverRestarted = false
        this.swarmWaitCalledInWave = true
        for (const w of swarmSpawnedNames(input, ev.stepKey)) {
          this.pendingSwarmWorkers.add(w); this.completedSwarmWorkers.delete(`swarm:${w.toLowerCase()}`)
        }
      } else if (action === 'kill') {
        const target = pick(input, 'name', 'Name')?.trim()
        if (target) {
          for (const w of [...this.pendingSwarmWorkers]) {
            if (w === target || w.startsWith(`${target}-`)) { this.pendingSwarmWorkers.delete(w); this.completedSwarmWorkers.add(`swarm:${w.toLowerCase()}`) }
          }
          if (this.pendingSwarmWorkers.size === 0 && this.pendingSwarmWait) { this.pendingSwarmWait = false; this.completedSwarmWait = true }
        }
      }
      return true
    }
    if (name === 'swarm_wait') {
      if (failed) { this.openAsyncTools.delete(ev.stepKey); return true }
      if (active) { this.serverRestarted = false; this.openAsyncTools.set(ev.stepKey, ''); return true }
      this.openAsyncTools.delete(ev.stepKey); this.serverRestarted = false; this.pendingSwarmWait = true; this.completedSwarmWait = false; this.swarmWaitCalledInWave = true
      return true
    }
    if (name === 'invoke_subagent') {
      if (failed) { this.openAsyncTools.delete(ev.stepKey); return true }
      if (active) { this.serverRestarted = false; this.openAsyncTools.set(ev.stepKey, ''); return true }
      this.openAsyncTools.delete(ev.stepKey); this.sawSubagentSpawnInTurn = true
      const subId = extractSubagentIdFromText(output)
      if (subId && !this.killedSubagents.has(subId) && !this.completedSubagents.has(subId)) { this.serverRestarted = false; this.pendingSubagents.add(subId) }
      return true
    }
    if (name === 'send_message') {
      if (failed || active) return true
      const recipient = pick(input, 'Recipient', 'recipient')?.trim()
      if (recipient && !this.killedSubagents.has(recipient) && this.knownSubagentIds().has(recipient)) {
        this.serverRestarted = false; this.completedSubagents.delete(recipient); this.pendingSubagents.add(recipient)
      }
      return true
    }
    return false
  }

  private noteScheduleTool(
    ev: Extract<AgyEvent, { kind: 'step' }>,
    input: Record<string, unknown>,
    output: string,
    failed: boolean,
    active: boolean,
  ): void {
    if (failed) {
      for (const [k, s] of [...this.pendingSchedules.entries()]) if (k === ev.stepKey || s.stepKey === ev.stepKey) this.pendingSchedules.delete(k)
      return
    }
    if (active) return
    if (!this.scheduleReleaseArmed && !isDaemonInput(input) && !hasCronInput(input)) {
      const duration = scheduleDurationSeconds(input)
      if (duration <= 0) return
      const prompt = normalizeCommandText(pick(input, 'Prompt', 'prompt') ?? '')
      const schedToken = parseBackgroundHandoff(output, this.sid)?.taskToken ?? extractTaskToken(output)
      this.serverRestarted = false
      this.resolvedSchedules.delete(ev.stepKey)
      this.pendingSchedules.set(schedToken ?? ev.stepKey, {
        stepKey: ev.stepKey, ...(schedToken ? { taskToken: schedToken } : {}), ...(prompt !== '' ? { prompt } : {}),
        deadlineMs: this.now() + duration * 1000, condition: pick(input, 'TimerCondition', 'timer_condition') ?? 'never',
      })
      return
    }
    for (const v of [pick(input, 'Prompt', 'prompt'), pick(input, 'CronExpression', 'cron_expression')]) {
      const norm = normalizeCommandText(v ?? '')
      if (norm !== '') this.daemonCommands.add(norm)
    }
    this.markDaemonTask(parseBackgroundHandoff(output, this.sid)?.taskToken ?? extractTaskToken(output))
  }

  /** Record normalized tool steps from the live ACP turn stream. */
  noteEvent(ev: AgyEvent): void {
    if (ev.kind !== 'step' || ev.stepKind !== 'tool' || !ev.tool) return
    const { tool, input } = unwrapMcpTool(ev.tool.name, ev.tool.args)
    const name = tool.toLowerCase()
    const output = typeof ev.tool.output === 'string' ? ev.tool.output : ev.text
    const failed = isFailedToolEvent(ev)
    const active = ev.state === 'ACTIVE'
    if (this.noteLifecycleTool(ev, name, input, output, failed, active)) return
    if (isScheduleToolName(name)) { this.noteScheduleTool(ev, input, output, failed, active); return }
    const daemon = isDaemonInput(input) || this.daemonStepKeys.has(ev.stepKey)
    const cmd = normalizeCommandText(pick(input, 'CommandLine', 'command_line', 'command', 'cmd') ?? '')
    const handoff = parseBackgroundHandoff(output, this.sid)
    const bgArgToken = typeof input.bgTaskId === 'string' ? extractTaskToken(input.bgTaskId) : undefined
    if (daemon) {
      this.daemonStepKeys.add(ev.stepKey)
      if (cmd !== '') this.daemonCommands.add(cmd)
      this.markDaemonTask(handoff?.taskToken ?? bgArgToken ?? extractTaskToken(output))
      this.openAsyncTools.delete(ev.stepKey)
      return
    }
    if (failed) { this.openAsyncTools.delete(ev.stepKey); return }
    if (!CMD_OR_WORKFLOW_TOOLS.has(name) && bgArgToken === undefined) return
    if (active) { if (cmd !== '') this.daemonCommands.delete(cmd); this.serverRestarted = false; this.openAsyncTools.set(ev.stepKey, cmd); return }
    this.openAsyncTools.delete(ev.stepKey)
    const taskToken = handoff?.taskToken ?? (ev.state === 'RUNNING' ? bgArgToken : undefined)
    if (taskToken && !this.daemonTasks.has(taskToken) && !this.killedTasks.has(taskToken) && !this.completedTasks.has(taskToken)) {
      this.serverRestarted = false
      this.pendingTasks.add(taskToken)
    }
  }

  private cancelMatchingSchedules(senderOrId: string | undefined, eventTimeMs?: number): number {
    return cancelPendingScheduleEntries(
      this.pendingSchedules,
      this.resolvedSchedules,
      this.resolvedScheduleTokens,
      this.pendingTasks,
      senderOrId,
      eventTimeMs,
    )
  }

  private markDaemonTask(token: string | undefined): void {
    if (!token) return
    this.daemonTasks.add(token)
    this.pendingTasks.delete(token)
    resolveScheduleByToken(this.pendingSchedules, this.resolvedSchedules, this.resolvedScheduleTokens, token)
  }

  private recordCompletion(label: string, eventTimeMs?: number): void {
    this.lastCompletionSeq = ++this.seq
    this.lastCompletionAtMs = Math.max(this.lastCompletionAtMs, eventTimeMs ?? this.now())
    this.completedLabels.push(label)
  }

  private markTaskCompleted(taskToken: string, senderOrLabel?: string, eventTimeMs?: number): boolean {
    if (this.daemonTasks.has(taskToken) || this.killedTasks.has(taskToken)) return false
    const wasPendingTask = this.pendingTasks.delete(taskToken)
    const wasPendingSchedule = resolveScheduleByToken(this.pendingSchedules, this.resolvedSchedules, this.resolvedScheduleTokens, taskToken)
    const alreadyDone = this.completedTasks.has(taskToken)
    this.completedTasks.add(taskToken)
    const cancelled = this.cancelMatchingSchedules(senderOrLabel ?? taskToken, eventTimeMs)
    if ((!alreadyDone && (wasPendingTask || wasPendingSchedule)) || cancelled > 0) {
      this.recordCompletion(!alreadyDone && (wasPendingTask || wasPendingSchedule) ? taskToken : 'schedule', eventTimeMs)
      return true
    }
    return false
  }

  private resolveCompletionSignal(sender: string | undefined, content: string, eventTimeMs?: number): boolean {
    if (SERVER_RESTART_RE.test(content)) {
      this.serverRestarted = true
      this.pendingTasks.clear()
      this.pendingSubagents.clear()
      this.pendingSwarmWorkers.clear()
      this.pendingSwarmWait = false
      this.pendingSchedules.clear()
      this.openAsyncTools.clear()
      return true
    }
    if (isStillRunningHeartbeat(content)) return false

    const taskFromSender = sender ? /(?:^|\/)(task-\d+)$/i.exec(sender.trim())?.[1]?.toLowerCase() : undefined
    const taskFromContent =
      /Task id\s+"[^"]*?(task-\d+)"\s+finished/i.exec(content)?.[1]?.toLowerCase() ??
      /\b(task-\d+)\b[^\n]{0,80}\b(?:finished|exited|completed|timed out)/i.exec(content)?.[1]?.toLowerCase()
    const taskToken = taskFromSender ?? taskFromContent
    if (taskToken) return this.markTaskCompleted(taskToken, sender ?? taskToken, eventTimeMs)

    let changed = false
    const senderLeaf = sender ? (sender.includes('/') ? sender.slice(sender.lastIndexOf('/') + 1) : sender).trim() : ''
    const subErrMatch = /The subagent\b[\s\S]*?\bwith id\s+([A-Za-z0-9_-]{4,64})\b/i.exec(content)?.[1]
    const matchedSubIds = new Set<string>()
    if (senderLeaf && (this.pendingSubagents.has(senderLeaf) || this.completedSubagents.has(senderLeaf))) {
      matchedSubIds.add(senderLeaf)
    }
    if (subErrMatch && this.pendingSubagents.has(subErrMatch)) matchedSubIds.add(subErrMatch)
    if (matchedSubIds.size === 0) {
      for (const subId of this.pendingSubagents) {
        if (content.includes(subId)) matchedSubIds.add(subId)
      }
    }
    if (matchedSubIds.size > 0) {
      for (const subId of matchedSubIds) {
        if (this.pendingSubagents.delete(subId)) {
          this.completedSubagents.add(subId)
          this.recordCompletion(`subagent ${subId}`, eventTimeMs)
          this.cancelMatchingSchedules(sender ?? subId, eventTimeMs)
          changed = true
        }
      }
      return changed
    }

    if (this.pendingSwarmWait || this.pendingSwarmWorkers.size > 0) {
      let matchedWorker = false
      for (const w of [...this.pendingSwarmWorkers]) {
        if (senderLeaf === w || senderLeaf.startsWith(`${w}-`) || content.includes(w)) {
          this.pendingSwarmWorkers.delete(w)
          this.completedSwarmWorkers.add(`swarm:${w.toLowerCase()}`)
          matchedWorker = true
        }
      }
      if (!matchedWorker && this.pendingSwarmWorkers.size === 1) {
        for (const w of this.pendingSwarmWorkers) this.completedSwarmWorkers.add(`swarm:${w.toLowerCase()}`)
        this.pendingSwarmWorkers.clear()
        matchedWorker = true
      }
      const hadWait = this.pendingSwarmWait
      if (hadWait) { this.pendingSwarmWait = false; this.completedSwarmWait = true }
      if (matchedWorker || hadWait) {
        this.recordCompletion(senderLeaf || 'swarm', eventTimeMs)
        this.cancelMatchingSchedules(sender, eventTimeMs)
        changed = true
      }
    }

    if (sender && this.cancelMatchingSchedules(sender, eventTimeMs) > 0) {
      this.recordCompletion('schedule', eventTimeMs)
      changed = true
    }
    return changed
  }

  private isAlreadyResolvedCompletionMessage(sender: string | undefined, content: string): boolean {
    if (SERVER_RESTART_RE.test(content) || isStillRunningHeartbeat(content)) return false
    const taskToken = (sender ? /(?:^|\/)(task-\d+)$/i.exec(sender.trim())?.[1] : undefined)?.toLowerCase()
      ?? /Task id\s+"[^"]*?(task-\d+)"\s+finished/i.exec(content)?.[1]?.toLowerCase()
    if (taskToken) {
      return this.completedTasks.has(taskToken) && !this.daemonTasks.has(taskToken) && !this.killedTasks.has(taskToken) && TASK_COMPLETION_CONTENT_RE.test(content)
    }
    const senderLeaf = sender ? (sender.includes('/') ? sender.slice(sender.lastIndexOf('/') + 1) : sender).trim() : ''
    return senderLeaf !== '' && this.completedSubagents.has(senderLeaf)
  }

  private pollPendingTaskLogs(): boolean {
    if (!this.brainDir) return false
    let changed = false
    for (const taskToken of [...this.pendingTasks]) {
      const taskLogPath = join(this.brainDir, '.system_generated', 'tasks', `${taskToken}.log`)
      if (existsSync(taskLogPath) && TERMINAL_TASK_LOG_RE.test(readTaskTail(taskLogPath))) {
        if (this.markTaskCompleted(taskToken, taskToken)) changed = true
      }
    }
    return changed
  }

  /** Record pre-hold assistant text so a lagged initial PLANNER_RESPONSE cannot masquerade as an autonomous reply. */
  markHoldEntered(preHoldText: string): void {
    this.holdEntered = true
    this.preHoldTextNorm = normalizeCommandText(preHoldText)
  }

  /** Poll subagents/*.json, messages/, tasks/*.log, and transcript.jsonl for progress. */
  refreshFromDisk(): boolean {
    if (!this.brainDir) {
      const dir = this.explicitBrainDir ?? (this.sid !== '' ? findBrainDir(this.sid, this.accountHome) : null)
      if (dir === null) return false
      this.brainDir = dir
    }
    if (!this.baselined) this.baseline(false)

    let changed = false
    const nowMs = this.now()
    const entries = readTranscriptEntries(this.brainDir, this.transcriptCursor)
    let lastCausalBoundaryIdx = -1
    if (entries.length > 0) {
      changed = true
      for (let idx = 0; idx < entries.length; idx++) {
        const entry = entries[idx]!
        if (entry.type === 'PLANNER_RESPONSE') {
          const allNonHold = updateDaemonCommandsFromPlanner(entry.toolCalls, this.daemonCommands, this.scheduleReleaseArmed, CMD_OR_WORKFLOW_TOOLS, this.transcriptSchedules, entry.createdAtMs)
          if (allNonHold !== null) this.lastPlannerAllBgNonHold = allNonHold
        } else if (entry.type === 'GENERIC') {
          if (entry.status === 'RUNNING') {
            const classified = classifyTranscriptRunningTask(entry.content, this.sid, this.daemonTasks, this.daemonCommands, this.lastPlannerAllBgNonHold, this.openAsyncTools, this.transcriptSchedules, this.scheduleReleaseArmed, entry.createdAtMs)
            if (classified?.kind === 'daemon') this.markDaemonTask(classified.token)
            else if (classified?.kind === 'schedule') {
              reconcileTranscriptSchedule(classified, { pendingSchedules: this.pendingSchedules, resolvedSchedules: this.resolvedSchedules, resolvedScheduleTokens: this.resolvedScheduleTokens, daemonTasks: this.daemonTasks, killedTasks: this.killedTasks, completedTasks: this.completedTasks, nowMs })
              if (this.pendingSchedules.size > 0) this.serverRestarted = false
            } else if (classified?.kind === 'task' && !this.killedTasks.has(classified.token) && !this.completedTasks.has(classified.token) && !this.resolvedScheduleTokens.has(classified.token)) {
              this.serverRestarted = false; this.pendingTasks.add(classified.token); lastCausalBoundaryIdx = idx
            }
          } else if (entry.content.includes('Created the following subagent')) {
            const subId = extractSubagentIdFromText(entry.content)
            if (subId && !this.baselineSubagents.has(subId) && !this.killedSubagents.has(subId) && !this.completedSubagents.has(subId)) {
              this.serverRestarted = false; this.sawSubagentSpawnInTurn = true; this.pendingSubagents.add(subId); lastCausalBoundaryIdx = idx
            }
          }
        } else if (entry.type === 'SYSTEM_MESSAGE') {
          const sender = /sender=([^\s\n>]+)/i.exec(entry.content)?.[1]?.trim()
          if (this.resolveCompletionSignal(sender, entry.content, entry.createdAtMs)) lastCausalBoundaryIdx = idx
          else if (this.isAlreadyResolvedCompletionMessage(sender, entry.content)) {
            lastCausalBoundaryIdx = idx
            this.lastCompletionAtMs = Math.max(this.lastCompletionAtMs, entry.createdAtMs ?? nowMs)
          }
        }
      }
    }

    for (const [subId, state] of readSubagentDescriptorStates(this.brainDir)) {
      if (this.killedSubagents.has(subId)) continue
      if (this.sawSubagentSpawnInTurn && !this.baselineSubagents.has(subId) && !this.completedSubagents.has(subId)) {
        if ((state === '' || state === 'SUBAGENT_STATE_ALIVE') && !this.pendingSubagents.has(subId)) {
          this.pendingSubagents.add(subId)
          changed = true
        }
      }
      if (this.pendingSubagents.has(subId) && state !== '' && state !== 'SUBAGENT_STATE_ALIVE') {
        this.pendingSubagents.delete(subId)
        this.completedSubagents.add(subId)
        this.recordCompletion(`subagent ${subId}`, nowMs)
        this.cancelMatchingSchedules(subId)
        changed = true
      }
    }

    for (const msg of readUnseenBrainMessages(this.brainDir, this.seenMessageKeys)) {
      if (isStillRunningHeartbeat(msg.content)) continue
      if (this.resolveCompletionSignal(msg.sender, msg.content)) changed = true
      else if (msg.taskFromMsg && this.markTaskCompleted(msg.taskFromMsg, msg.sender ?? msg.taskFromMsg)) changed = true
    }

    if (this.pollPendingTaskLogs()) changed = true

    if (expirePendingSchedules(this.pendingSchedules, this.resolvedSchedules, this.resolvedScheduleTokens, this.now()) > 0) {
      changed = true
      if (this.holdEntered) this.recordCompletion('schedule', nowMs)
    }

    if (entries.length > 0) {
      // Re-check newly spawned tasks before reading PLANNER_RESPONSE so seq preserves causal order.
      for (let idx = Math.max(0, lastCausalBoundaryIdx + 1); idx < entries.length; idx++) {
        const entry = entries[idx]!
        if (entry.type === 'PLANNER_RESPONSE' && (entry.status === '' || entry.status === 'DONE' || entry.status === 'COMPLETED')) {
          if (entry.toolCallsCount === 0 && this.holdEntered && !this.preHoldMatchConsumed && this.lastCompletionSeq === 0) {
            if (matchesPreHoldResponse(entry.content, this.preHoldTextNorm)) {
              this.preHoldMatchConsumed = true
              continue
            }
          }
          if (entry.toolCallsCount === 0 && entry.createdAtMs !== undefined && this.lastCompletionAtMs > 0 && entry.createdAtMs + 2_500 < this.lastCompletionAtMs) {
            continue
          }
          this.lastPlannerSeq = ++this.seq
          if (entry.toolCallsCount === 0 && !this.hasPendingWork(nowMs)) {
            this.lastFinalPlannerSeq = this.lastPlannerSeq
            this.lastPlannerContent = entry.content
          }
        }
      }
    }
    return changed
  }

  hasPendingWork(nowMs = this.now()): boolean {
    if (this.serverRestarted) return false
    for (const s of this.pendingSchedules.values()) {
      if (nowMs < s.deadlineMs) return true
    }
    return (
      this.pendingTasks.size > 0 ||
      this.pendingSubagents.size > 0 ||
      this.pendingSwarmWorkers.size > 0 ||
      this.pendingSwarmWait ||
      this.openAsyncTools.size > 0
    )
  }

  hasUnansweredCompletion(): boolean {
    return !this.serverRestarted && this.lastCompletionSeq > this.lastPlannerSeq
  }

  shouldHold(nowMs = this.now()): boolean {
    return this.hasPendingWork(nowMs) || this.hasUnansweredCompletion()
  }

  beginAutonomousWave(): number {
    this.swarmWaitCalledInWave = false
    return this.seq
  }

  finishAutonomousWave(answered: boolean): void {
    if (!this.swarmWaitCalledInWave && answered && this.pendingSwarmWait) {
      this.pendingSwarmWait = false
      this.completedSwarmWait = true
    }
    if (answered) {
      this.lastPlannerSeq = Math.max(this.lastPlannerSeq, this.lastCompletionSeq)
    }
  }

  sawNewPlannerSince(sinceSeq: number): boolean {
    const floor = Math.max(sinceSeq, this.lastCompletionSeq)
    return this.lastPlannerSeq > floor
  }

  sawNewFinalPlannerSince(sinceSeq: number): boolean {
    const floor = Math.max(sinceSeq, this.lastCompletionSeq)
    return this.lastFinalPlannerSeq > floor
  }

  getResolvedWork(): ResolvedBackgroundWork {
    const swarms = new Set(this.completedSwarmWorkers)
    if (!this.pendingSwarmWait && this.completedSwarmWait) swarms.add('swarm_wait')
    return {
      tasks: new Set([...this.completedTasks, ...this.killedTasks]),
      subagents: new Set([...this.completedSubagents, ...this.killedSubagents]),
      swarms,
      schedules: new Set(this.resolvedSchedules),
    }
  }

  latestPlannerContent(): string { return this.lastPlannerContent }

  activePendingTaskIds(): string[] { return [...this.pendingTasks] }

  describePending(): string[] {
    return [
      ...this.pendingTasks,
      ...[...this.pendingSubagents].map((id) => `subagent:${id.slice(0, 8)}`),
      ...[...this.pendingSwarmWorkers].map((w) => `swarm:${w}`),
      ...(this.pendingSwarmWait ? ['swarm_wait'] : []),
      ...(this.pendingSchedules.size > 0 ? [`schedule(${this.pendingSchedules.size})`] : []),
      ...(this.openAsyncTools.size > 0 ? [`async-tool(${this.openAsyncTools.size})`] : []),
    ]
  }

  consumeCompletedSummary(): string {
    const items = this.completedLabels.splice(0, this.completedLabels.length)
    return items.length > 0 ? items.join(', ') : 'background work'
  }
}
