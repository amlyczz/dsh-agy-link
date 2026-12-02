// Fragment-aware trailing `⚠` banner gate for ACP streaming updates.
//
// `agy acp` streams `agent_message_chunk` pieces (`fragment: true`). Holding a
// trailing `⚠` prefix until a line resolves keeps multi-chunk upstream banners
// (e.g. `"⚠ "` -> `"UNAVAILABLE (code 503): "` -> `"The service is..."`) from
// flipping `sawRealOutput`, firing `onFirstOutput()`, or leaking into chat text,
// while normal prose starting with `⚠` is released verbatim.
import { isAgyFailureBanner, isAgyQuotaBannerLine, TrailingBannerTracker, type AgyEvent } from '../../common/types.ts'

const MAX_PENDING_WARN_CHARS = 320

export interface GatedAcpEvent {
  ev: AgyEvent
  update: Record<string, unknown>
}

function isPotentialWarnContinuation(text: string): boolean {
  const trimmedStart = text.trimStart()
  if (!/^⚠/.test(trimmedStart) || trimmedStart.length > MAX_PENDING_WARN_CHARS) return false
  const lines = text.split(/\r?\n/)
  if (lines.length === 1) return true
  if (isAgyFailureBanner(text) || isAgyQuotaBannerLine(text.trim())) return true
  if (lines.length >= 2 && lines[lines.length - 1]!.trim() === '') {
    const trimmed = text.trim()
    return isAgyFailureBanner(trimmed) || isAgyQuotaBannerLine(trimmed)
  }
  return false
}

export class AcpBannerGate {
  private held: GatedAcpEvent[] = []
  private heldText = ''

  constructor(private readonly banners: TrailingBannerTracker) {}

  /** Buffer potential trailing `⚠` banners; emit confirmed non-banner events immediately. */
  push(ev: AgyEvent, update: Record<string, unknown>): GatedAcpEvent[] {
    if (ev.kind === 'init') return [{ ev, update }]
    if (ev.kind !== 'step' || ev.stepKind !== 'text') {
      const released = this.flush()
      this.banners.note(ev)
      released.push({ ev, update })
      return released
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
    if (/^\s*⚠/.test(ev.text) && isPotentialWarnContinuation(ev.text)) {
      this.held.push({ ev, update })
      this.heldText = ev.text
      return []
    }
    if (ev.text.includes('\n')) {
      const lastNl = ev.text.lastIndexOf('\n')
      const tail = ev.text.slice(lastNl + 1)
      if (/^\s*⚠/.test(tail) && isPotentialWarnContinuation(tail)) {
        const prefixText = ev.text.slice(0, lastNl + 1)
        const prefixEv: AgyEvent = { ...ev, text: prefixText }
        const tailEv: AgyEvent = { ...ev, text: tail }
        this.banners.note(prefixEv)
        this.held.push({ ev: tailEv, update })
        this.heldText = tail
        return [{ ev: prefixEv, update }]
      }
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
    this.held = []
    this.heldText = ''
  }
}
