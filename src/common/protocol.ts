// Typed plugin extensions to dsh-llm's GenerateOptions.
//
// `GenerateOptions.purpose` is the host's own union ('compaction' |
// 'session-title'); this plugin adds two private routes. Extending the
// interface is impossible (the unions would intersect to never), so the
// adapter accepts the host type at the boundary and narrows to this alias
// internally. Before this file every access was an `options as { agyX?: ... }`
// cast (six of them in the adapter alone).
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { AgyEvent, AgyTransportMode, PermissionMode } from './types.ts'

export type KnownAgyPurpose = 'chat' | 'compaction' | 'session-title' | 'translation' | 'image'
/**
 * A declared purpose. `dsh-llm` lets producer packages declare their own
 * purposes (module augmentation of `LlmRequestPurposeMap`) and states that a
 * forwarding adapter may accept any string, so this alias stays open instead
 * of narrowing the host's value to a compile-time lie (issue #262).
 */
export type AgyPurpose = KnownAgyPurpose | (string & {})

export interface AgyTranslateSession {
  /** Persona + how to read the DSH session history; sent once per conversation. */
  setup: string
  /** The reply being translated; sent on every call. */
  text: string
}

export interface AgyAccountInfo {
  id: string
  /** HOME agy actually used for this run (isolated dir or the system HOME). */
  home: string
}

export interface BridgeLease {
  /** Opaque host-only receipt, never part of the MCP wire format. */
  sealTurn?(): object
  bridgeTools?: GenerateOptions['tools']
  serverName: string
  bind(owner: string): string
  resume(): void
  /**
   * Keep the bound route alive across a mid-turn continuation cut (e.g.
   * `agy_tool` mirroring replay) until `until` settles, the host turn aborts,
   * or the next step takes over.
   */
  hold?(until: Promise<void>): void
  /** Release the route. Returns true when it released synchronously. */
  close(): boolean
  /**
   * Wait (bounded) for an in-flight PTC dispatch owned by this step to finish
   * emitting its session events before the host closes the turn (issue #304).
   */
  drain?(): Promise<void>
}

export type AgyGenerateOptions = Omit<GenerateOptions, 'purpose'> & {
  purpose?: AgyPurpose
  agyTranslateSession?: AgyTranslateSession
  agyImagePrompt?: string
  agyPermissionMode?: PermissionMode
  agyAgent?: string
  agySettings?: string | Record<string, unknown>
  agyJsonSchema?: string | Record<string, unknown>
  agySandbox?: boolean
  agyTransport?: AgyTransportMode
  agyOnEvent?: (ev: AgyEvent) => void
  agyOnAccount?: (info: AgyAccountInfo) => void
  /** Extra model whose own quota bucket must be clear for this call (image generation). */
  agyQuotaModel?: string
  /** Accounts that must not serve this call (the caller is rotating a model-scoped bucket). */
  agyAvoidAccountIds?: readonly string[]
}
