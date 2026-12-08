// Effort capability policy for agy models (issue #67).
//
// agy refuses the WHOLE invocation when `--effort` is passed to a model that
// does not accept one, and that refusal arrives before any output. Effort
// support is a MODEL property, but our catalog only knows it as advisory (the
// fallback list is a guess and agy builds differ). The refusal names the exact
// model, which is what makes learning it possible: we remember refusals in
// memory and ask the host to persist them so the picker row disappears.
//
// Moved out of src/host/adapter.ts unchanged; the adapter keeps its public
// effort methods as one-line delegates.

import { LlmError } from '@deepseek-ai/dsh-llm'
import { Err, type PluginConfig } from '../common/types.ts'
import { defaultEffortFor, type CatalogEntry } from '../domain/models/parse.ts'

/** Same-model comparison that ignores a provider prefix and case. */
export function sameModelId(a: string, b: string): boolean {
  const norm = (s: string): string => s.trim().toLowerCase().replace(/^.*\//, '')
  return norm(a) === norm(b) && norm(a) !== ''
}

/**
 * agy refuses the WHOLE invocation when `--effort` is passed to a model that
 * does not accept one (issue #67, agy 1.4.6 / Windows):
 *
 *   invalid model selection (--model "gemini-3.8-flash" --effort "medium"):
 *   --effort is not supported for model "gemini-3.8-flash"
 *
 * @param text - stdout envelope error, stderr tail, or a mapped failure message.
 * @returns the refused model id, or null when this is not an effort refusal.
 */
export function parseEffortUnsupported(text: string): string | null {
  if (text === '' || !/--effort/i.test(text)) return null
  const named = text.match(/--effort(?:\s+"?[A-Za-z0-9._-]+"?)?\s+is not supported for model\s+"?([A-Za-z0-9._:\/-]+)"?/i)
  if (named !== null && named[1] !== undefined && named[1] !== '') return named[1]
  if (/invalid model selection/i.test(text) && /--effort[^\n:]*(?:is not supported|not supported|unsupported)/i.test(text)) {
    const model = text.match(/--model\s+"?([A-Za-z0-9._:\/-]+)"?/i)
    if (model !== null && model[1] !== undefined && model[1] !== '') return model[1]
  }
  return null
}

/**
 * Detect when agy refuses a model because the current active account/settings
 * do not have access to it:
 * `invalid model selection (--model "claude-opus-4-6-thinking" --effort ""): model claude-opus-4-6-thinking is not recognized as a known model or custom model in settings`
 *
 * @param text - stdout envelope error, stderr tail, or a mapped failure message.
 * @returns the unrecognized model id, or null when this is not a model-recognition refusal.
 */
export function parseModelNotRecognized(text: string): string | null {
  if (text === '' || !/not recognized as a known model/i.test(text)) return null
  const m = text.match(/invalid model selection.*?model\s+["']?([^\s"':]+)["']?\s+is not recognized as a known model/i)
    ?? text.match(/model\s+["']?([^\s"':]+)["']?\s+is not recognized as a known model/i)
  return m && m[1] ? m[1] : null
}

/**
 * In-memory effort-refusal cache, seeded once from the host's persisted list
 * and grown by each learned refusal.
 */
export class EffortPolicy {
  private cache: Set<string> | null = null
  private seedKey = ''
  /** Models learned in THIS process: survive an external edit of the seed. */
  private readonly learned = new Set<string>()

  constructor(
    private readonly seed: () => readonly string[] | undefined,
    private readonly log?: (msg: string) => void,
    private readonly onLearned?: (model: string) => void,
  ) {}

  /** Models currently known to reject `--effort` (persisted seed + learned). */
  unsupportedModels(): string[] {
    return [...this.models()]
  }

  /** True when `--effort` must not be passed to this model. */
  isUnsupported(model: string): boolean {
    if (model === '') return false
    for (const known of this.models()) {
      if (sameModelId(known, model)) return true
    }
    return false
  }

  /** Learn a refusal: remember it, tell the host to persist + refresh the picker. */
  learn(model: string): void {
    if (model === '') return
    const set = this.models()
    if (this.isUnsupported(model)) return
    set.add(model)
    this.learned.add(model)
    this.log?.(
      'agy refused --effort for model "' + model + '" — it is now run without an effort flag'
        + ' (effort support is advisory in the catalog; see issue #67)',
    )
    try {
      this.onLearned?.(model)
    } catch {
      // Persistence is best-effort: the in-process learning already unblocks it.
    }
  }

  private models(): Set<string> {
    const raw = this.seed() ?? []
    const seeded = (Array.isArray(raw) ? raw : []).filter((m) => typeof m === 'string' && m.trim() !== '')
    const key = seeded.join('\u0000')
    // Re-seed when the host's persisted list changed (e.g. an operator cleared
    // a false refusal) while keeping refusals learned in this process. Without
    // this, editing effort-unsupported.json needed a DSH restart (issue #115).
    if (this.cache === null || key !== this.seedKey) {
      this.seedKey = key
      this.cache = new Set([...seeded, ...this.learned])
    }
    return this.cache
  }
}

/**
 * Resolve the effective reasoning effort for one adapter turn across Gemini,
 * Argon, and Claude 5.5+ models (never gated on `startsWith('gemini')`).
 */
export function resolveAttemptEffort(opts: {
  model: string
  cfg: PluginConfig
  entry: CatalogEntry | undefined
  requestedEffort: unknown
  suppressEffort: boolean
  pinLowEffort: boolean
  isOneShotOverride?: boolean
  isEffortUnsupported: (model: string) => boolean
}): string | undefined {
  const { model, cfg, entry, requestedEffort, suppressEffort, pinLowEffort, isOneShotOverride, isEffortUnsupported } = opts
  if (suppressEffort) return undefined
  const effectiveId = (model === '' ? cfg.defaultModel : model).toLowerCase()
  const canEvaluate =
    entry !== undefined ||
    effectiveId.startsWith('gemini') ||
    effectiveId.startsWith('argon') ||
    /^claude-(?:sonnet|opus)-5-5/.test(effectiveId)
  if (!canEvaluate || isEffortUnsupported(model)) return undefined
  if (pinLowEffort) return 'low'
  if (requestedEffort !== undefined) {
    const wanted = String(requestedEffort)
    if (entry && entry.efforts === null) {
      if (isOneShotOverride) return undefined
      throw new LlmError('model ' + model + ' has no selectable reasoning efforts', Err.UNSUPPORTED_REASONING_EFFORT)
    }
    if (entry && entry.efforts && !entry.efforts.includes(wanted)) {
      if (isOneShotOverride) return defaultEffortFor(entry, cfg)
      throw new LlmError('reasoning effort ' + wanted + ' is not supported by ' + model, Err.UNSUPPORTED_REASONING_EFFORT)
    }
    return wanted
  }
  return entry && entry.efforts ? defaultEffortFor(entry, cfg) : undefined
}