// Fragment-aware trailing `⚠` banner gate for ACP streaming updates.
//
// `agy acp` streams `agent_message_chunk` pieces (`fragment: true`). Holding a
// trailing `⚠` prefix until a line resolves keeps multi-chunk upstream banners
// (e.g. `"⚠ "` -> `"UNAVAILABLE (code 503): "` -> `"The service is..."`) from
// flipping `sawRealOutput`, firing `onFirstOutput()`, or leaking into chat text,
// while normal prose starting with `⚠` is released verbatim.
import {
  isAgyFailureBanner, isAgyQuotaBannerLine, isPotentialAgyFailureBanner, trailingAgyWarningOffset,
  TrailingBannerTracker, type AgyEvent,
} from '../../common/types.ts'

const MAX_PENDING_WARN_CHARS = 320

export interface GatedAcpEvent {
  ev: AgyEvent
  update: Record<string, unknown>
}

function isPotentialWarnContinuation(text: string): boolean {
  return isAgyFailureBanner(text) || isAgyQuotaBannerLine(text) ||
    (text.length <= MAX_PENDING_WARN_CHARS && isPotentialAgyFailureBanner(text))
}

export class AcpBannerGate {
  private held: GatedAcpEvent[] = []
  private heldText = ''
  private atLineStart = true

  constructor(private readonly banners: TrailingBannerTracker) {}

  /** Buffer potential trailing `⚠` banners; emit confirmed non-banner events immediately. */
  push(ev: AgyEvent, update: Record<string, unknown>): GatedAcpEvent[] {
    if (ev.kind === 'init') return [{ ev, update }]
    if (ev.kind !== 'step' || ev.stepKind !== 'text') {
      const released = this.flush()
      this.banners.note(ev)
      this.atLineStart = true
      released.push({ ev, update })
      return released
    }
    const startsAtLine = ev.fragment !== true || this.atLineStart
    this.atLineStart = (startsAtLine || ev.text.includes('\n')) && /(?:^|\n)[ \t]*$/.test(ev.text)
    if (this.held.length > 0 && ev.fragment !== true) {
      this.held = []
      this.heldText = ''
    }
    if (this.held.length > 0) {
      this.held.push({ ev, update })
      this.heldText += ev.text
      if (isPotentialWarnContinuation(this.heldText)) return []
      const items = this.held
      this.held = []
      this.heldText = ''
      for (const item of items) this.banners.note(item.ev)
      return items
    }
    const offset = trailingAgyWarningOffset(ev.text, startsAtLine)
    if (offset >= 0 && isPotentialWarnContinuation(ev.text.slice(offset))) {
      const tailEv: AgyEvent = { ...ev, text: ev.text.slice(offset) }
      this.held.push({ ev: tailEv, update })
      this.heldText = tailEv.text
      if (offset === 0) return []
      const prefixEv: AgyEvent = { ...ev, text: ev.text.slice(0, offset) }
      this.banners.note(prefixEv)
      return [{ ev: prefixEv, update }]
    }
    if (this.banners.note(ev)) return []
    return [{ ev, update }]
  }

  /** Resolve any held `⚠` buffer at turn end (or before a non-text event). */
  flush(): GatedAcpEvent[] {
    if (this.held.length === 0) return []
    const combined = this.heldText
    const items = this.held
    this.held = []
    this.heldText = ''
    if (isAgyFailureBanner(combined)) {
      this.banners.note({ kind: 'step', stepKind: 'text', text: combined })
      return []
    }
    if (isAgyQuotaBannerLine(combined)) {
      return []
    }
    this.banners.note({ kind: 'step', stepKind: 'text', text: combined })
    return items
  }

  reset(): void {
    this.atLineStart = true
    this.held = []
    this.heldText = ''
  }
}
