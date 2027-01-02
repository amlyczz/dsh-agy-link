// Durable DSH session -> agy conversation binding record (spec ADR-4).

/**
 * Strip a trailing account suffix (`:acc_<...>`, `:primary`, `:gemini_api_key`,
 * or `:gemini_key:<id>`) to identify the owning DSH session.
 */
export function baseSessionKey(key: string): string {
  const geminiKeyIdx = key.lastIndexOf(':gemini_key:')
  if (geminiKeyIdx >= 0) {
    const keyId = key.slice(geminiKeyIdx + ':gemini_key:'.length)
    if (/^[A-Za-z0-9_-]+$/.test(keyId)) return key.slice(0, geminiKeyIdx)
  }
  const colon = key.lastIndexOf(':')
  if (colon >= 0) {
    const suffix = key.slice(colon + 1)
    if (suffix === 'primary' || suffix === 'gemini_api_key' || /^acc_[A-Za-z0-9_]+$/.test(suffix)) {
      return key.slice(0, colon)
    }
  }
  return key
}

export interface SessionBinding {
  conversationId: string
  /** DSH message count at bind/update time (digest watermark). */
  lastMessageCount: number
  /**
   * Total characters of the message texts DSH handed us on the last turn.
   * DSH can compact without changing `lastMessageCount` (it prunes tool results
   * in place), so this is the second watermark compaction detection uses
   * (issue #286).
   */
  lastSurfaceChars?: number
  /**
   * Identity of the newest `<compacted-summary>` / `compact-checkpoint` message.
   * A small compaction can replace one summary and drop a couple of nodes —
   * under the 20% count threshold — but the artifact id/length still rotates
   * (issue #286).
   */
  lastCompactionKey?: string
  /**
   * Count and newest identity of local partial-pruning checkpoints
   * (`spine-checkpoint` / `spine-fold` from `dsh-live-compact`). Advancing this
   * watermark shrinks DSH's surface without invalidating the warm agy
   * server-side conversation (issue #439).
   */
  lastSpineKey?: string
  updatedAt: number
  model?: string
  /** Last confirmed reasoning effort for this conversation (preserved by warm compaction resume to avoid cache busts). */
  effort?: string
  /**
   * Attachment ids already forwarded to this agy conversation. Images ride
   * as staged files referenced from the prompt; without this watermark every
   * tool-hop continuation re-attached the whole history's screenshots.
   * Capped (see `SENT_IMAGE_IDS_MAX`) — order is oldest-first.
   */
  sentImageIds?: string[]
  /** Hashes acknowledged by this agy conversation on a successful turn. */
  sentSystemHash?: string
  sentSnapshotHashes?: Record<string, string>
  /** Earliest expiry of a referenced system/snapshot archive. */
  prefixFilesExpireAt?: number
  prefixDirectoryHash?: string
  /**
   * The last turn on this conversation was cut mid-flight (Stop button, steer
   * preemption, idle watchdog). agy's server-side turn has no finalized reply,
   * so the next prompt carries an explicit "do not continue that unfinished
   * work" boundary — without it the model answers the interrupted question
   * instead of the newest user message.
   */
  interrupted?: boolean
  /** Last measured per-call context input tokens for this session. */
  lastInputTokens?: number
  /**
   * Estimated fixed context overhead (agy system prompt + built-in and DSH MCP
   * tool schemas) measured on the last confirmed turn as
   * `lastInputTokens - estimatePromptTokens(prompt)`. Used by the compaction
   * card to estimate afterTokens without dropping the fixed overhead (#373).
   */
  lastContextOverheadTokens?: number
  /** Original working directory where this agy conversation was opened (preserves prompt cache on resume). */
  cwd?: string
}
