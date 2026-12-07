// Active-work protection for persistent `agy acp` processes.
//
// An `agy acp` server outlives individual turns and can own background work
// even when `backgroundWakeup` (DSH-side auto-followup) is turned off:
//   1. Detached OS worker children (`run_command` with `IsDaemon: true` or
//      exceeded `WaitMsBeforeAsync`) running directly under `agy acp`.
//   2. Standing recurring crons (`schedule({ CronExpression })`) and pending
//      one-shot timers (`DurationSeconds`) hosted inside agy's runtime.
//   3. Alive subagents (`SUBAGENT_STATE_ALIVE` under `.system_generated/subagents/`).
//
// `AcpSessionPool` consults this guard before evicting any idle process so an
// active session is never killed at the 15-minute idle sweep.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { ReadableRecordingLike, ResolvedBackgroundWork } from '../../common/background-types.ts'
import { findBrainDir } from '../../runtime/agy/db/paths.ts'
import type { ProcessRow } from '../../runtime/agy/process-table.ts'
import { listSubagentStates, taskIdFromMessage } from '../background/brain-poll.ts'
import { extractAttemptBackgroundSignals, type ExtractedBackgroundSignals } from '../background/schedule-parse.ts'
import type { StrayDeps } from './strays.ts'

/** Direct child commands that belong to ACP's idle MCP infrastructure, not user background work. */
const MCP_INFRA_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s"'/\\])(?:mcp-sanitize|bridge)\.mjs(?:["'\s]|$)/i,
  /(?:^|\s)--mcp(?:\s|=|$)/i,
  /modelcontextprotocol/i,
  /(?:^|[\s"'/\\])(?:[\w@.-]*[-_/])?(?:mcp|mcp-server|server-mcp)(?:\.(?:mjs|cjs|js|ts|py|exe))?(?:["'\s/\\]|$)/i,
]

const TERMINAL_TASK_LOG_RE = /(?:The command exited with code \d+|Command exited with code \d+|\[exit code \d+\]|\[command timed out)/i
const SERVER_RESTART_RE = /stopped due to server restart/i
const ONE_SHOT_GRACE_MS = 30_000
const KEEP_ALIVE_LOG_THROTTLE_MS = 10 * 60_000

/** True when a direct child of `agy acp` is persistent MCP bridge/server plumbing. */
export function isMcpInfrastructureChild(commandLine: string): boolean {
  const cmd = commandLine.trim()
  if (cmd === '') return true
  return MCP_INFRA_PATTERNS.some((re) => re.test(cmd))
}

/** Direct non-MCP child processes currently running under `rootPid`. */
export function findActiveWorkerChildren(rows: readonly ProcessRow[], rootPid: number): ProcessRow[] {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return []
  const out: ProcessRow[] = []
  for (const row of rows) {
    if (row.pid <= 0 || row.pid === rootPid) continue
    if (row.parentPid !== rootPid) continue
    if (isMcpInfrastructureChild(row.commandLine)) continue
    out.push(row)
  }
  return out
}

/** Compact summary of active worker child processes for pool logs. */
export function describeWorkerChildren(children: readonly ProcessRow[]): string {
  return children
    .slice(0, 3)
    .map((c) => `${c.pid}:${c.commandLine.trim().slice(0, 48)}`)
    .join(', ')
}

/** True when any subagent descriptor under `brainDir` is still alive. */
export function hasAliveSubagentInBrain(brainDir: string, resolvedSubagents?: ReadonlySet<string>): boolean {
  for (const [id, state] of listSubagentStates(brainDir)) {
    if (resolvedSubagents?.has(id)) continue
    if (state === '' || state === 'SUBAGENT_STATE_ALIVE') return true
  }
  return false
}

function readTail(filePath: string): string {
  try {
    const st = statSync(filePath)
    if (!st.isFile() || st.size === 0) return ''
    const raw = readFileSync(filePath, 'utf8')
    return raw.length <= 4096 ? raw : raw.slice(-4096)
  } catch {
    return ''
  }
}

/**
 * True when `.system_generated/messages/` or `tasks/<taskId>.log` proves that
 * `taskId` (e.g. `task-26`) has already exited or been stopped by a restart.
 */
export function taskHasCompletedInBrain(brainDir: string, taskId: string): boolean {
  const want = taskId.trim().toLowerCase()
  if (want === '') return false
  const logPath = join(brainDir, '.system_generated', 'tasks', `${want}.log`)
  if (existsSync(logPath) && TERMINAL_TASK_LOG_RE.test(readTail(logPath))) return true

  const msgBase = join(brainDir, '.system_generated', 'messages')
  for (const dir of [msgBase, join(msgBase, 'undelivered')]) {
    if (!existsSync(dir)) continue
    try {
      for (const file of readdirSync(dir)) {
        if (!file.endsWith('.json')) continue
        let parsed: unknown
        try {
          parsed = JSON.parse(readFileSync(join(dir, file), 'utf8'))
        } catch {
          continue
        }
        const from = taskIdFromMessage(parsed)
        if (from !== undefined && from.toLowerCase() === want) return true
        const content = parsed && typeof parsed === 'object' ? (parsed as { content?: unknown }).content : undefined
        if (typeof content === 'string' && content.toLowerCase().includes(want) && SERVER_RESTART_RE.test(content)) {
          return true
        }
      }
    } catch {
      // ignore missing/unreadable message directory
    }
  }
  return false
}

export interface PersistentSessionEntry {
  acpSessionId: string
  sessionKey: string
  brainDir: string | null
  crons: Set<string>
  detachedTasks: Set<string>
  resolvedSubagents: Set<string>
  oneShotUntil: number
}

export interface IdleCandidateProc {
  pid: number | null
  lastUsedAt: number
  isAlive(): boolean
  isBusy?: boolean
  hasActivePrompt?: () => boolean
  hasOpenSession?: (sid: string) => boolean
}

export interface IdleEvictCallbacks<P extends IdleCandidateProc> {
  canEvict: (key: string, proc: P, now: number) => boolean
  evict: (key: string, proc: P, now: number) => void
  onKeepAlive?: (key: string, proc: P, workers: readonly ProcessRow[], now: number) => void
}

/**
 * Pool-owned active-work guard: tracks standing background sessions across
 * turns and verifies live worker child processes before idle eviction.
 */
export class ActiveWorkGuard {
  private readonly sessions = new Map<string, PersistentSessionEntry>()
  private readonly lastKeepLogAt = new Map<number, number>()
  private lastKnownWorkerPids = new Set<number>()
  private probeInFlight: Promise<void> | null = null
  private disposed = false

  constructor(
    private readonly deps: StrayDeps | null,
    private readonly isArchived?: (sessionKey: string) => boolean,
    private readonly log?: (msg: string) => void,
  ) {}

  dispose(): void {
    this.disposed = true
    this.sessions.clear()
    this.lastKeepLogAt.clear()
    this.lastKnownWorkerPids.clear()
  }

  clearSession(acpSessionId: string): void {
    if (acpSessionId !== '') this.sessions.delete(acpSessionId)
  }

  noteProcessExit(pid: number | null | undefined): void {
    if (pid !== null && pid !== undefined) {
      this.lastKnownWorkerPids.delete(pid)
      this.lastKeepLogAt.delete(pid)
    }
  }

  hasRecentWorkerChildren(pid: number | null | undefined): boolean {
    return pid !== null && pid !== undefined && this.lastKnownWorkerPids.has(pid)
  }

  noteAttemptSettled(
    acpSessionId: string,
    sessionKey: string,
    recording: ReadableRecordingLike,
    accountHome?: string,
    now = Date.now(),
    resolvedInTurn?: ResolvedBackgroundWork,
  ): void {
    if (this.disposed || acpSessionId === '') return
    const signals = extractAttemptBackgroundSignals(recording, now, resolvedInTurn, acpSessionId)
    this.recordSignals({
      acpSessionId,
      sessionKey,
      brainDir: findBrainDir(acpSessionId, accountHome),
      signals,
      ...(resolvedInTurn === undefined ? {} : { resolvedInTurn }),
      now,
    })
  }

  recordSignals(opts: {
    acpSessionId: string
    sessionKey: string
    brainDir?: string | null
    signals: ExtractedBackgroundSignals
    resolvedInTurn?: ResolvedBackgroundWork
    now?: number
  }): void {
    const { acpSessionId, sessionKey, signals, resolvedInTurn } = opts
    const now = opts.now ?? Date.now()
    if (this.disposed || acpSessionId === '') return
    let entry = this.sessions.get(acpSessionId)

    if (entry) {
      for (const killed of signals.killedTaskIds) {
        const token = killed.toLowerCase()
        entry.crons.delete(token)
        entry.detachedTasks.delete(token)
      }
      if (resolvedInTurn?.tasks) {
        for (const t of resolvedInTurn.tasks) {
          entry.detachedTasks.delete(t.toLowerCase())
          entry.crons.delete(t.toLowerCase())
        }
      }
      if (resolvedInTurn?.subagents) {
        for (const id of resolvedInTurn.subagents) entry.resolvedSubagents.add(id)
      }
    }

    const resolvedSubSet = entry ? entry.resolvedSubagents : resolvedInTurn?.subagents
    const hasNewCrons = signals.recurringCrons.length > 0
    const detachedWithIds = signals.backgroundTools.filter((t) => t.detached && t.taskId !== undefined)
    const maxOneShotDelay = signals.schedules.reduce((m, s) => Math.max(m, s.delayMs), 0)
    const brainDir = opts.brainDir ?? entry?.brainDir ?? null
    const hasSubagent = brainDir !== null && hasAliveSubagentInBrain(brainDir, resolvedSubSet)

    if (!entry && !hasNewCrons && detachedWithIds.length === 0 && maxOneShotDelay === 0 && !hasSubagent) return

    if (!entry) {
      entry = {
        acpSessionId,
        sessionKey,
        brainDir,
        crons: new Set(),
        detachedTasks: new Set(),
        resolvedSubagents: new Set(resolvedInTurn?.subagents ?? []),
        oneShotUntil: 0,
      }
      this.sessions.set(acpSessionId, entry)
    } else {
      if (sessionKey !== '') entry.sessionKey = sessionKey
      if (brainDir !== null) entry.brainDir = brainDir
    }

    for (const c of signals.recurringCrons) {
      entry.crons.add((c.taskId ?? c.stepKey).toLowerCase())
    }
    for (const t of detachedWithIds) {
      entry.detachedTasks.add(t.taskId!.toLowerCase())
    }
    if (maxOneShotDelay > 0) {
      entry.oneShotUntil = Math.max(entry.oneShotUntil, now + maxOneShotDelay + ONE_SHOT_GRACE_MS)
    }
    if (!this.isEntryActive(entry, now)) this.sessions.delete(acpSessionId)
  }

  private isEntryActive(entry: PersistentSessionEntry, now: number): boolean {
    if (entry.sessionKey !== '' && this.isArchived?.(entry.sessionKey) === true) return false
    if (entry.brainDir !== null) {
      for (const taskId of [...entry.detachedTasks]) {
        if (taskHasCompletedInBrain(entry.brainDir, taskId)) entry.detachedTasks.delete(taskId)
      }
      for (const cronId of [...entry.crons]) {
        if (/^task-\d+$/i.test(cronId) && taskHasCompletedInBrain(entry.brainDir, cronId)) entry.crons.delete(cronId)
      }
      if (hasAliveSubagentInBrain(entry.brainDir, entry.resolvedSubagents)) return true
    }
    if (entry.crons.size > 0 || entry.detachedTasks.size > 0) return true
    if (entry.oneShotUntil > now) return true
    return false
  }

  isSessionProtected(acpSessionId: string, now = Date.now()): boolean {
    const entry = this.sessions.get(acpSessionId)
    if (!entry) return false
    if (this.isEntryActive(entry, now)) return true
    this.sessions.delete(acpSessionId)
    return false
  }

  hasProtectedSession(proc: IdleCandidateProc, now = Date.now()): boolean {
    if (this.sessions.size === 0 || typeof proc.hasOpenSession !== 'function') return false
    for (const [sid, entry] of [...this.sessions.entries()]) {
      if (!proc.hasOpenSession(sid)) continue
      if (this.isEntryActive(entry, now)) return true
      this.sessions.delete(sid)
    }
    return false
  }

  hasProtectedDshSession(sessionKey: string, now = Date.now()): boolean {
    if (sessionKey === '') return false
    for (const [sid, entry] of [...this.sessions.entries()]) {
      if (entry.sessionKey !== sessionKey) continue
      if (this.isEntryActive(entry, now)) return true
      this.sessions.delete(sid)
    }
    return false
  }

  /**
   * Reconcile idle eviction candidates against the live OS process table.
   * Synchronous when `deps` is null or sync-only; non-blocking when `listAsync`
   * is present so sweeps never stall the host event loop (#229).
   */
  reconcileIdleCandidates<P extends IdleCandidateProc>(
    candidates: readonly [string, P][],
    now: number,
    cb: IdleEvictCallbacks<P>,
  ): number {
    if (candidates.length === 0) return 0
    if (this.deps === null) {
      let evicted = 0
      for (const [k, p] of candidates) {
        if (!cb.canEvict(k, p, now)) continue
        cb.evict(k, p, now)
        evicted++
      }
      return evicted
    }

    if (this.deps.listAsync === undefined) {
      const rows = this.deps.list()
      return this.applyRows(candidates, rows, now, cb)
    }

    if (this.probeInFlight !== null) return 0
    const listAsync = this.deps.listAsync
    this.probeInFlight = (async () => {
      try {
        const rows = await listAsync()
        if (this.disposed) return
        this.applyRows(candidates, rows, Date.now(), cb)
      } catch {
        // Table read failed — leave processes alone until the next sweep.
      } finally {
        this.probeInFlight = null
      }
    })()
    return 0
  }

  private applyRows<P extends IdleCandidateProc>(
    candidates: readonly [string, P][],
    rows: readonly ProcessRow[],
    now: number,
    cb: IdleEvictCallbacks<P>,
  ): number {
    let evicted = 0
    for (const [k, p] of candidates) {
      if (!cb.canEvict(k, p, now)) continue
      const pid = p.pid
      if (pid !== null && pid > 0) {
        if (rows.length === 0 && this.lastKnownWorkerPids.has(pid)) {
          // Transient empty table read (e.g. `ps` timeout): do not evict a
          // process that was just observed owning live worker children.
          p.lastUsedAt = now
          continue
        }
        const workers = findActiveWorkerChildren(rows, pid)
        if (workers.length > 0) {
          this.lastKnownWorkerPids.add(pid)
          p.lastUsedAt = now
          this.logKeepAlive(pid, workers, now)
          cb.onKeepAlive?.(k, p, workers, now)
          continue
        }
        this.lastKnownWorkerPids.delete(pid)
      }
      cb.evict(k, p, now)
      evicted++
    }
    return evicted
  }

  private logKeepAlive(pid: number, workers: readonly ProcessRow[], now: number): void {
    const prev = this.lastKeepLogAt.get(pid) ?? 0
    if (now - prev < KEEP_ALIVE_LOG_THROTTLE_MS) return
    this.lastKeepLogAt.set(pid, now)
    this.log?.(`[acp-pool] keeping pid=${pid} alive — active child process(es): ${describeWorkerChildren(workers)}`)
  }
}
