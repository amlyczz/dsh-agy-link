// Safety cap for in-memory streaming text accumulators to guard against
// runaway degeneration / unbounded memory growth while leaving normal
// responses completely untouched.

import { createHash, type Hash } from 'node:crypto'

export const MAX_STREAM_TEXT_CHARS = 2 * 1024 * 1024

export const STREAM_TEXT_TRUNCATION_MARKER =
  '\n\n[…output truncated: stream accumulator safety cap reached…]\n'

export interface CappedAppendResult {
  text: string
  truncated: boolean
}

/**
 * Append `addition` to `current` without exceeding `maxChars` of accumulated
 * text. Appends `STREAM_TEXT_TRUNCATION_MARKER` at most once when the cap is
 * first crossed; subsequent calls while `alreadyTruncated` is true are O(1)
 * no-ops.
 */
export function appendCapped(
  current: string,
  addition: string,
  alreadyTruncated = false,
  maxChars = MAX_STREAM_TEXT_CHARS,
): CappedAppendResult {
  if (alreadyTruncated) return { text: current, truncated: true }
  if (!addition) return { text: current, truncated: false }
  const remaining = maxChars - current.length
  if (remaining > 0 && addition.length <= remaining) {
    return { text: current + addition, truncated: false }
  }
  let base = current
  let end = remaining > 0 ? remaining : 0
  // Never split a UTF-16 surrogate pair at the truncation boundary (including cross-chunk).
  if (end > 0) {
    const last = addition.charCodeAt(end - 1)
    if (last >= 0xd800 && last <= 0xdbff) end -= 1
  } else if (base.length > 0) {
    const last = base.charCodeAt(base.length - 1)
    if (last >= 0xd800 && last <= 0xdbff) base = base.slice(0, -1)
  }
  // Detach the prefix: V8 slices can otherwise pin an entire runaway chunk.
  const kept = end > 0 ? Buffer.from(addition.slice(0, end), 'utf16le').toString('utf16le') : ''
  return {
    text: base + kept + STREAM_TEXT_TRUNCATION_MARKER,
    truncated: true,
  }
}

/** A capped prefix alone cannot distinguish a repeated snapshot from a rewrite
 * past the cap. Only on overflow, keep a streaming fingerprint of the original
 * UTF-16 units (including pairs split between chunks), not the discarded text. */
export class StreamHistory {
  private retained = { text: '', truncated: false }
  private digest?: Hash
  length = 0

  get text(): string { return this.retained.text }

  append(delta: string): void {
    const prev = this.retained
    this.retained = appendCapped(prev.text, delta, prev.truncated)
    if (this.retained.truncated && !this.digest) this.digest = createHash('sha256').update(prev.text, 'utf16le')
    this.digest?.update(delta, 'utf16le')
    this.length += delta.length
  }

  /** Use the caller's usual diff below the limit; never diff against a marker. */
  delta(next: string, diff: (prev: string, next: string) => string, separator = '\n'): string {
    if (!this.digest) return diff(this.text, next)
    if (next.length >= this.length) {
      const prefix = createHash('sha256').update(next.slice(0, this.length), 'utf16le').digest()
      if (prefix.equals(this.digest.copy().digest())) return next.slice(this.length)
    }
    return separator + next
  }
}
