// Session-binding resolution for one prompt plan: WHICH agy conversation this
// hop continues, and when that binding is dropped (model switch, compaction).
//
// Split out of prompt.ts: a binding's lifecycle is a responsibility of its own,
// separate from assembling prompt text, and prompt.ts sits at the 600-line
// budget. The dependency points one way only — prompt.ts imports this module —
// so the plan's dependency contract (`PromptPlanDeps`) lives here as well and
// is re-exported from prompt.ts for its existing importers.
import type { Message } from '@deepseek-ai/dsh-llm'
import type { CompactionNotice } from '../common/compaction.ts'
import type { ManagedAccount } from '../common/pool-types.ts'
import type { PluginConfig } from '../common/types.ts'
import { baseSessionKey } from '../common/session-binding.ts'
import { isPeerNotice } from '../common/source-kinds.ts'
import type { SessionBinding, SessionStore } from '../host/sessions.ts'
import type { ImageRefLike } from '../common/media-types.ts'
import { resolveModelSlug } from '../domain/models/parse.ts'
import type { CallContext } from './call-context.ts'
import type { DeliverContextOptions } from './context-delivery.ts'
import { isToolResultMessage, textOf, type ForeignSource } from './prompt-text.ts'
import { clearStaleFamilyModelBindings } from './stale-model-bindings.ts'

/** Projection of a live AgyAdapter run needed for binding adoption. */
export interface ActiveRunView {
  isSettled: boolean
  conversationId: string | null
  accountHome?: string
}

export interface PromptPlanDeps {
  store: SessionStore
  /** Reads image bytes from DSH attachment storage (multimodal staging). */
  readImage?: (ref: ImageRefLike) => Promise<Uint8Array | null>
  /** Look up the live run owning a session (for conversation adoption). */
  getActiveRun: (sessionKey: string) => ActiveRunView | undefined
  /** Per-session "recently compacted" timestamps (mutated in place). */
  recentlyCompactedSessions: Map<string, number>
  /** Delivers a history digest: inline when small, tail-inline + archive file when large. */
  deliverContext: (
    digest: string,
    sessionKey: string,
    extraAddDirs: string[],
    opts?: DeliverContextOptions,
  ) => Promise<string>
}

/** What `resolvePromptBinding` hands back to prompt assembly. */
export interface ResolvedPromptBinding {
  binding: SessionBinding | undefined
  compactionNotice: CompactionNotice | undefined
  /** Measured fixed context overhead from the pre-compaction binding (#373). */
  contextOverheadTokens?: number
  /**
   * The call borrowed the sessionId but cannot be a continuation of it (a
   * third-party one-shot). The caller must not persist a binding for it.
   */
  foreignOneShot?: boolean
}

/**
 * A plugin one-shot that borrowed the main `sessionId` (`@xia-sc/dsh-git`
 * asking for a commit message): ONE hand-built user message — no `id`, no
 * `source`, which every loop-produced message carries — against a binding that
 * recorded far more messages. It must not resume, compact or overwrite that
 * binding; it gets its own agy conversation and leaves `sessions.json` alone
 * (issue #275).
 *
 * Deliberately narrow: a real chat turn after a compaction is handled by the
 * artifact check above, and a genuine first turn has no binding to compare
 * with. `options.system` is NOT part of the test — legitimate chat turns carry
 * it too (see test/provider/system-budget.test.ts).
 */
function isForeignOneShot(messages: readonly Message[], binding: SessionBinding): boolean {
  if (messages.length !== 1) return false
  if (binding.lastMessageCount < messages.length * 4) return false
  const only = messages[0] as { role?: unknown; id?: unknown; source?: unknown } | undefined
  return only !== undefined && only.role === 'user' && only.id === undefined && only.source === undefined
}

export interface ResolveBindingInput {
  cfg: PluginConfig
  ctx: CallContext
  account: ManagedAccount | undefined
  activeModel: string
  currentModel: string
  persistBinding: boolean
  bindingKey: string
  sessionAccountKey: string
  messages: readonly Message[]
  lastAssistantIdx: number
  deps: PromptPlanDeps
}

function blockText(b: unknown): string {
  if (!b || typeof b !== 'object') return ''
  const blk = b as { type?: unknown; text?: unknown; content?: unknown }
  if (typeof blk.text === 'string') return blk.text
  if (blk.type === 'tool-result' && Array.isArray(blk.content)) {
    return blk.content.map(blockText).join('')
  }
  return ''
}

/** Flatten one message's blocks to text (compaction-artifact sniffing only). */
function messageText(m: unknown): string {
  const content = (m as { content?: unknown }).content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(blockText).join('')
}

const COMPACTION_SUMMARY_BLOCK_RE = /^<compacted-summary>[\s\S]*?<\/compacted-summary>/im

/** Strip Markdown fenced code examples so quoted snippets never look like artifacts (#373). */
function stripFencedCode(text: string): string {
  if (!text.includes('```') && !text.includes('~~~')) return text
  return text.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, '')
}

function isCompactionArtifactMessage(m: Message, text: string): boolean {
  if (isToolResultMessage(m) || isPeerNotice(m)) return false
  const kind = (m as unknown as ForeignSource).source?.kind
  if (kind === 'compact-checkpoint') return true
  return COMPACTION_SUMMARY_BLOCK_RE.test(stripFencedCode(text))
}

function spineCheckpointIdentity(m: Message, index: number): string | undefined {
  if (isToolResultMessage(m)) return undefined
  const src = (m as unknown as { source?: { kind?: unknown; foldId?: unknown; compactionId?: unknown } }).source
  const kind = src?.kind
  if (kind !== 'spine-checkpoint' && kind !== 'spine-fold') return undefined
  const rawId = src?.foldId ?? src?.compactionId ?? (m as { id?: unknown }).id
  const id = typeof rawId === 'string' && rawId !== '' ? rawId : `#${index}`
  return `${kind}:${id}`
}

function parseSpineCount(key: string | undefined): number | undefined {
  if (typeof key !== 'string') return undefined
  const sep = key.indexOf(':')
  if (sep <= 0) return undefined
  const count = Number(key.slice(0, sep))
  return Number.isSafeInteger(count) && count >= 0 ? count : undefined
}

/**
 * True when DSH picked up a new `dsh-live-compact` partial-pruning checkpoint
 * (`spine-checkpoint` / `spine-fold`) without decreasing the checkpoint count
 * (issue #439).
 */
export function isSpinePruneAdvance(prevKey: string | undefined, nextKey: string | undefined): boolean {
  if (nextKey === undefined || nextKey === prevKey) return false
  const prevCount = parseSpineCount(prevKey)
  const nextCount = parseSpineCount(nextKey)
  if (nextCount === undefined) return false
  return prevCount === undefined || nextCount >= prevCount
}

export interface CompactionSurface {
  /** Total characters of every message text DSH handed us this turn. */
  chars: number
  /** Identity of the newest compaction artifact, when the list carries one. */
  key?: string
  /** Count + newest identity of `spine-checkpoint` / `spine-fold` nodes (#439). */
  spineKey?: string
}

/**
 * The two shape-independent compaction signals (issue #286).
 *
 * `chars` catches DSH pruning tool results in place — the message count does not
 * move, so a count-only watermark sees nothing. `key` catches a small
 * compaction that replaces one summary and drops a couple of nodes: the count
 * stays within 20% but the artifact identity rotates.
 *
 * Tool-result messages (`read_file` of `context-transfer/<session>/*.md`, source files,
 * etc.) still count toward `chars` so in-place pruning is detected, but they
 * NEVER supply `key` — otherwise reading a digest containing an old
 * `<compacted-summary>` would trigger a false compaction loop on the next turn.
 */
export function compactionSurface(messages: readonly Message[]): CompactionSurface {
  let chars = 0
  let key: string | undefined
  let spineCount = 0
  let newestSpine: string | undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m) continue
    const text = messageText(m)
    chars += text.length
    if (key === undefined && isCompactionArtifactMessage(m, text)) {
      const id = (m as { id?: unknown }).id
      key = `${typeof id === 'string' ? id : '#' + i}:${text.length}`
    }
    const spineId = spineCheckpointIdentity(m, i)
    if (spineId !== undefined) {
      spineCount += 1
      if (newestSpine === undefined) newestSpine = spineId
    }
  }
  const spineKey = spineCount > 0 && newestSpine !== undefined ? `${spineCount}:${newestSpine}` : undefined
  return {
    chars,
    ...(key === undefined ? {} : { key }),
    ...(spineKey === undefined ? {} : { spineKey }),
  }
}

interface CompactionDetection {
  compacted: boolean
  keyRotated: boolean
  countDropped: boolean
  spinePruned: boolean
}

/**
 * A count drop is only one of three shapes a compaction takes (issue #286):
 *  - the artifact identity rotated (a small compaction replaced the summary),
 *  - the surface shrank materially (tool results pruned in place),
 *  - or the message list itself dropped.
 * A growing history never matches any of them, so ordinary turns keep the
 * conversation. Legacy bindings carry neither new watermark and are adopted.
 */
function classifyCompaction(binding: SessionBinding, messages: readonly Message[]): CompactionDetection {
  const surface = compactionSurface(messages)
  const keyRotated = binding.lastCompactionKey !== undefined && surface.key !== undefined &&
    binding.lastCompactionKey !== surface.key
  const before = binding.lastSurfaceChars
  // Below this floor a percentage is meaningless: a 12-message fixture losing
  // one 2-char message is a 9% "drop" but no compaction (issue #273 invariant).
  // Real histories that matter are 100K+ characters.
  const surfaceShrank = typeof before === 'number' && before >= 4_000 && before - surface.chars >= 400 &&
    surface.chars < before * 0.92
  const countDropped = (messages.length <= 4 && binding.lastMessageCount >= 5) ||
    (binding.lastMessageCount > 10 && messages.length < Math.floor(binding.lastMessageCount * 0.8)) ||
    (binding.lastMessageCount <= 10 && messages.length < binding.lastMessageCount - 2)
  const spinePruned = !keyRotated && isSpinePruneAdvance(binding.lastSpineKey, surface.spineKey)
  return {
    compacted: keyRotated || (!spinePruned && (surfaceShrank || countDropped)),
    keyRotated,
    countDropped,
    spinePruned,
  }
}

/**
 * The watermarks a binding writer must persist for `detectCompaction` to work
 * on the next turn (issue #286).
 */
export function bindingWatermarks(
  messages: readonly Message[],
  binding: SessionBinding | undefined,
): Pick<SessionBinding, 'lastSurfaceChars' | 'lastCompactionKey' | 'lastSpineKey'> {
  const surface = compactionSurface(messages)
  const lastSpineKey = surface.spineKey ?? binding?.lastSpineKey
  return {
    lastSurfaceChars: surface.chars,
    lastCompactionKey: surface.key ?? binding?.lastCompactionKey,
    ...(lastSpineKey !== undefined ? { lastSpineKey } : {}),
  }
}

/**
 * Shared watermark computation for binding writers: keeps the high-water mark
 * on ordinary shrinks (#273), and rebases on a confirmed `spine-checkpoint` /
 * `spine-fold` advance (#439).
 */
export function resolveBindingWatermark(
  messages: readonly Message[],
  binding: SessionBinding | undefined,
  stored: SessionBinding | undefined,
  finalId: string,
): {
  watermarks: Pick<SessionBinding, 'lastSurfaceChars' | 'lastCompactionKey' | 'lastSpineKey'>
  prevCount: number
  watermarkBaseline: number
  spineRebased: boolean
} {
  const prevCount = Math.max(binding?.lastMessageCount ?? 0, stored?.lastMessageCount ?? 0)
  const watermarks = bindingWatermarks(messages, binding)
  const prevSpineKey = stored?.lastSpineKey ?? binding?.lastSpineKey
  const spineRebased = binding !== undefined && binding.conversationId === finalId &&
    isSpinePruneAdvance(prevSpineKey, watermarks.lastSpineKey)
  const watermarkBaseline = binding === undefined || binding.conversationId === finalId
    ? (spineRebased ? Math.min(prevCount, messages.length) : prevCount)
    : 0
  return { watermarks, prevCount, watermarkBaseline, spineRebased }
}

/**
 * Whether the list carries evidence of a real compaction: a non-user message
 * (excluding tool results) or an explicit compaction checkpoint. A bare user
 * list never qualifies — it is a one-shot caller that borrowed the sessionId,
 * not a compacted history (issue #275).
 */
function hasCompactionArtifact(messages: readonly Message[]): boolean {
  return messages.some((m) => {
    if (isToolResultMessage(m)) return false
    const role = (m as { role?: string }).role
    return (role !== undefined && role !== 'user') || isCompactionArtifactMessage(m, messageText(m))
  })
}

function buildCompactionNotice(
  binding: SessionBinding,
  messages: readonly Message[],
  detection: CompactionDetection,
): CompactionNotice {
  const beforeTokens = typeof binding.lastInputTokens === 'number' && binding.lastInputTokens > 0
    ? binding.lastInputTokens
    : Math.round(binding.lastMessageCount * 750)
  const items = Math.max(0, binding.lastMessageCount - messages.length)
  let extractedSummary: string | undefined
  // Only scrape `<compacted-summary>` when a new/rotated checkpoint or message
  // drop occurred — an in-place tool prune (`!keyRotated && !countDropped`)
  // keeps the old checkpoint untouched and must not re-display a stale summary.
  if (detection.keyRotated || detection.countDropped) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]
      if (!msg || isToolResultMessage(msg)) continue
      const txt = textOf(msg)
      if (!isCompactionArtifactMessage(msg, txt)) continue
      const m = /<compacted-summary>([\s\S]*?)<\/compacted-summary>/i.exec(stripFencedCode(txt))
      if (m && m[1]) {
        extractedSummary = m[1].trim()
        break
      }
    }
  }
  return {
    beforeTokens,
    afterTokens: 0,
    items,
    ...(extractedSummary ? { summary: extractedSummary } : {}),
  }
}

/**
 * Look up (or adopt) the agy conversation binding for this session, then apply
 * model-switch and compaction invalidation. Returns the binding to use for
 * prompt assembly plus any compaction notice to surface downstream.
 */
export function resolvePromptBinding(input: ResolveBindingInput): ResolvedPromptBinding {
  const { cfg, ctx, account, activeModel, currentModel, persistBinding, bindingKey, sessionAccountKey, messages, lastAssistantIdx, deps } = input
  // Non-persisting calls (aux helpers, one-shot translation) never resume the
  // main agy conversation, so reading or shrinking the main session's binding
  // would slice their prompt to a delta or corrupt the main watermark.
  if (!persistBinding) return { binding: undefined, compactionNotice: undefined }
  const { sessionKey, isAux } = ctx

  let binding = sessionAccountKey !== '' ? deps.store.get(sessionAccountKey) : undefined
  if (binding === undefined && bindingKey !== '') {
    binding = deps.store.get(bindingKey)
    if (binding === undefined && account === undefined) {
      for (const [k, b] of Object.entries(deps.store.all())) {
        // Match only the exact base session (e.g. `sess`, `sess:primary`,
        // `sess:acc_1`), never a longer session id that merely shares the
        // prefix (`sess:branch:acc_1`).
        if (baseSessionKey(k) === bindingKey) {
          binding = b
          break
        }
      }
    }
  }

  if (binding !== undefined && isForeignOneShot(messages, binding)) {
    // Ignore, never delete: the main conversation stays bound for its own turns.
    return { binding: undefined, compactionNotice: undefined, foreignOneShot: true }
  }

  // If a live run already owns this session and has named an agy conversation,
  // adopt it before prompt assembly. A tool-cut or caller abort used to drop
  // that id entirely, so the next hop started a brand new conversation with a
  // digest-only prompt (issue #35). The live run must belong to the SAME
  // account: a conversation id from account A's isolated HOME does not exist
  // under account B, and adopting it there produced "conversation not found".
  if (binding === undefined && !isAux && sessionKey !== '') {
    const live = deps.getActiveRun(sessionKey)
    const liveCid = live !== undefined && !live.isSettled && (live.accountHome ?? '') === (account?.dir ?? '')
      ? live.conversationId
      : null
    if (liveCid) {
      binding = {
        conversationId: liveCid,
        lastMessageCount: Math.max(0, lastAssistantIdx + 1),
        updatedAt: Date.now(),
        model: activeModel === '' ? cfg.defaultModel : activeModel,
      }
    }
  }

  // Model switch detection: drop stale agy conversation binding only when the
  // normalized underlying model slug actually changed (avoids busting Google
  // prompt cache on effort-only or alias-only variations).
  if (
    persistBinding &&
    binding !== undefined &&
    binding.model &&
    resolveModelSlug(binding.model) !== resolveModelSlug(currentModel)
  ) {
    if (sessionAccountKey !== '') deps.store.delete(sessionAccountKey)
    clearStaleFamilyModelBindings(deps.store, bindingKey, currentModel, account)
    binding = undefined
  }

  // Compaction detection (ADR-013): If DSH compacted history or cleared earlier
  // turns, messages.length drops significantly below the recorded watermark.
  // Invalidate the stale agy conversation binding so a clean agy session is
  // started and seeded with the compacted summary. Minor fluctuations (e.g.
  // 1-2 messages removed by telemetry filtering) should NOT invalidate the
  // binding, but simply update the watermark.
  const lastCompactedAt = sessionKey ? deps.recentlyCompactedSessions.get(sessionKey) : undefined
  const now = Date.now()
  // Every branch requires the artifact, not just a short list (issue #275).
  const contextOverheadTokens = binding?.lastContextOverheadTokens
  const detection = binding !== undefined && hasCompactionArtifact(messages) &&
    (!lastCompactedAt || now - lastCompactedAt > 60_000)
    ? classifyCompaction(binding, messages)
    : undefined
  let compactionNotice: CompactionNotice | undefined = undefined
  if (persistBinding && binding !== undefined && detection?.compacted) {
    compactionNotice = buildCompactionNotice(binding, messages, detection)
    if (sessionKey) {
      deps.recentlyCompactedSessions.set(sessionKey, now)
      if (deps.recentlyCompactedSessions.size > 200) {
        for (const [k, t] of deps.recentlyCompactedSessions) {
          if (now - t > 120_000) deps.recentlyCompactedSessions.delete(k)
        }
      }
      for (const k of Object.keys(deps.store.all())) {
        if (k === sessionKey || k.startsWith(sessionKey + ':')) {
          deps.store.delete(k)
        }
      }
    } else if (sessionAccountKey !== '') {
      deps.store.delete(sessionAccountKey)
    }
    binding = undefined
  } else if (binding !== undefined && detection?.spinePruned && messages.length < binding.lastMessageCount) {
    // Realign the in-memory view for prompt slicing without mutating the store
    // before the turn succeeds (keeps retries idempotent, #439).
    binding = {
      ...binding,
      lastMessageCount: Math.min(binding.lastMessageCount, Math.max(0, lastAssistantIdx + 1)),
    }
  }
  // No watermark update on a non-compaction shrink (issue #273): lowering it
  // raises the compaction threshold forever and pins an oversized conversation.

  return {
    binding,
    compactionNotice,
    ...(typeof contextOverheadTokens === 'number' && contextOverheadTokens >= 0 ? { contextOverheadTokens } : {}),
  }
}
