// Input role contracts for one agy attempt (extracted from attempt.ts so the
// role decomposition stays well within the 600-line module budget).
import type { Message } from '@deepseek-ai/dsh-llm'
import type { ManagedAccount, ModelFamily, RouteTier } from '../common/pool-types.ts'
import type { AgyEvent, AgyTransportMode, PluginConfig } from '../common/types.ts'
import type { SessionBinding } from '../common/session-binding.ts'
import type { PromptPlan } from './prompt.ts'
import type { SystemWatermarks } from './system-budget.ts'

/** One user-visible ACP channel notice. */
export interface AcpSessionNotice {
  /**
   * acp-reset: the persisted session vanished and was rebuilt from a digest.
   * acp-drain-aborted: a background task was cut short (account switch / eviction).
   */
  kind: 'acp-reset' | 'acp-drain-aborted'
  /** Markdown text shown in the conversation. */
  text: string
}

/** Routing, account & model selection inputs for one attempt. */
export interface AttemptRoutingInput {
  cfg: PluginConfig
  bin: string
  permissionMode: PluginConfig['permissionMode']
  account: ManagedAccount | undefined
  family: ModelFamily
  routeTier?: RouteTier
  /** Second model whose quota bucket must be clear (image: the image model). */
  quotaModel?: string
  /** Accounts this request must avoid (model-scoped rotation). */
  avoidAccountIds?: readonly string[]
  /** Account id whose token was already pre-refreshed by the caller (avoids double refresh). */
  tokenRefreshedFor?: string
}

/** Prompt, message history & multimodal attachment inputs for one attempt. */
export interface AttemptPromptInput {
  sessionKey: string
  workspaceRoot: string
  isAux: boolean
  isBackgroundAux?: boolean
  prompt: string
  model: string
  activeModel: string
  effort: string | undefined
  addDirs: readonly string[]
  messages: readonly Message[]
  newlySentImageIds: readonly string[]
  stagedImages?: readonly { path: string; mediaType: string }[]
  /** Optional system prompt text eligible for ACP `_meta.antigravity.systemPrompt.append`. */
  systemPromptAppend?: string
}

/** Session binding & context-transfer inputs for one attempt. */
export interface AttemptContextInput {
  systemWatermarks?: SystemWatermarks
  cliPromptPlan?: (fresh: boolean) => Promise<PromptPlan>
  freshPromptPlan?: () => Promise<PromptPlan>
  persistBinding: boolean
  /** True when a read-only compaction call temporarily borrows the main conversationId without mutating its binding. */
  compactionResume?: boolean
  binding: SessionBinding | undefined
  sessionAccountKey: string
}

/** Bridge & agy CLI override flags for one attempt. */
export interface AttemptBridgeInput {
  bridgeRoute?: string
  bridgeTurn?: object
  askBridge?: { url: string; token: string } | null
  agent?: string
  agySettings?: string
  jsonSchema?: string
  sandbox?: boolean
  transport?: AgyTransportMode
}

/** Per-turn cancellation signal and live event tap. */
export interface AttemptRuntimeInput {
  signal: AbortSignal | undefined
  agyOnEvent: ((ev: AgyEvent) => void) | undefined
}

/** Everything one attempt needs. Values are produced by streamAttempt. */
export type AttemptInput =
  & AttemptRoutingInput
  & AttemptPromptInput
  & AttemptContextInput
  & AttemptBridgeInput
  & AttemptRuntimeInput
