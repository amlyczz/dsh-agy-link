// Browser-side shape of the host's orchestration snapshot.
//
// Mirrors `src/features/orchestration/live.ts` (which the browser cannot import:
// it reaches into the host's subagent registry). Keep the two in step — the
// panel is a pure projection of this document.

export type SeatRole = 'planner' | 'executor' | 'unknown'

export interface OrchestrationSeat {
  role: SeatRole
  model: string
  short: string
  calls: number
  contextTokens?: number
  cacheReadTokens?: number
  inputTokens: number
  outputTokens: number
  lastAt: number
}

export interface OrchestrationStep {
  seq: number
  tool: string
  brief: string
  seat: SeatRole
  model?: string
  state: 'ACTIVE' | 'DONE' | 'ERROR' | 'CANCELED'
  startedAt: number
  endedAt?: number
}

export interface OrchestrationTodo {
  text: string
  state: 'pending' | 'in_progress' | 'done'
}

export interface OrchestrationContext {
  used?: number
  size?: number
  /** Which seat's call produced this reading; absent on older host builds. */
  seat?: SeatRole
  at: number
}

export interface SubagentItem {
  conversationId: string
  role: string
  typeName: string
  state?: string
  running: boolean
  lastAction: string
  startedAt: number
  lastAt: number
}

/** Detached agy background-task output (kept out of the conversation stream). */
export interface BackgroundTaskItem {
  taskId: string
  lines: string[]
  skipped: number
  updatedAt: number
}

export interface OrchestrationSnapshot {
  session: string
  conversationId: string
  live: boolean
  seats: OrchestrationSeat[]
  steps: OrchestrationStep[]
  todos: OrchestrationTodo[]
  plan?: { text: string; at: number }
  mode?: string
  title?: string
  context: OrchestrationContext
  subagents: SubagentItem[]
  background: BackgroundTaskItem[]
  updatedAt: number
}

export interface OrchestrationResponse {
  ok?: boolean
  /** The host runs with `showOrchestration: false`; there is nothing to poll for. */
  disabled?: boolean
  orchestration: OrchestrationSnapshot | null
}

export interface ToolSeatEntry {
  seat: SeatRole
  model?: string
  short?: string
  tool: string
  at: number
}

export interface ToolSeatsResponse {
  ok?: boolean
  /** The host runs with `showOrchestration: false`: no attribution to fetch. */
  disabled?: boolean
  seats: Record<string, ToolSeatEntry>
}