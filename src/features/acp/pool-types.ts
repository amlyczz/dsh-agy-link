// Shared types for AcpSessionPool drain lifecycle and options.
import type { PermissionMode } from '../../common/types.ts'
import type { PluginConfig } from '../../common/types.ts'
import type { AcpProcess, AcpProcessOptions } from './client.ts'
import type { StrayDeps } from './strays.ts'

/** One session still owed background work by a draining process. */
export interface AcpDrainSession {
  /** agy-side ACP session id (what the pool knows). */
  acpSessionId: string
  /** DSH session key the user actually sees ('' when unknown). */
  sessionKey: string
}

export interface AcpDrainExpiredInfo {
  /** Pool keys of the processes that hit the drain deadline and were closed. */
  keys: readonly string[]
  /** Sessions that were still retained on those processes. */
  sessions: readonly string[]
  /** Same sessions, with the DSH key needed to address the transcript. */
  targets: readonly AcpDrainSession[]
  /** Why they were drained in the first place ('account-switch' | 'capacity'). */
  reason: string
}

export interface AcpDrainClosedInfo {
  keys: readonly string[]
  /** Sessions that were still retained when the process was closed. */
  sessions: readonly string[]
  targets: readonly AcpDrainSession[]
  reason: string
  /** True when the drain hit its budget instead of finishing on its own. */
  expired: boolean
}

export interface AcpPoolOptions {
  bin: () => string | null
  cfg: () => PluginConfig
  log?: (msg: string) => void
  maxProcesses?: number
  /** Upper bound on total live processes including `|scope:` bridged peers (default `max(4, maxProcesses)`; at the bound the least-recently-used idle, unretained peer is evicted). */
  maxScopedProcesses?: number
  idleTtlMs?: number
  /** Recycle an idle shared ACP child after this many distinct bridge descriptors. */
  maxSessionRoutes?: number
  createProcess?: (opts: AcpProcessOptions) => AcpProcess
  /** Warn once when a drain exceeds its budget. Occupied sessions stay alive. */
  onDrainExpired?: (info: AcpDrainExpiredInfo) => void
  /**
   * Called whenever a draining process is closed (finished or expired). The
   * host uses it to put the primary credential back into the Windows slot; it
   * must not raise its own user-visible notice (onDrainExpired owns that).
   */
  onDrainClosed?: (info: AcpDrainClosedInfo) => void
  /** Called when the last live or draining process is gone. */
  onIdle?: () => void
  /** True when the DSH session is archived and its standing background pins may be released. */
  isArchived?: (sessionKey: string) => boolean
  /** Process-table hooks for stray sweeping and active child-process checks (`null` disables). */
  strays?: StrayDeps | null
}

export interface DrainingEntry {
  /** Unique per drain: a key can be drained more than once over a session. */
  id: string
  key: string
  proc: AcpProcess
  startedAt: number
  deadline: number
  reason: string
  /**
   * Sessions that still had background work on this process when it started
   * draining. Snapshotted here because the caller that reports the closure is
   * the very retain that just let go — by then the live refcount is gone, and
   * the host still needs to know WHICH sessions lost their background work.
   */
  sessions: readonly AcpDrainSession[]
}

export interface RetainedSession {
  acpSessionId: string
  sessionKey: string
  count: number
}
