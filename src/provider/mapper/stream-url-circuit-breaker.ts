/** Marker inside Google grounding redirect URLs emitted by `search_web`. */
export const GROUNDING_URL_MARKER = 'vertexaisearch.cloud.google.com/grounding-api-redirect/'
export const GROUNDING_URL_MAX_LENGTH = 1024
export const STREAMED_URL_MAX_LENGTH = 4096
export const URL_TRUNCATED_NOTICE = ' [链接过长已截断]'
const URL_PREFIX_SCAN_LENGTH = 128

type UrlMode = 'normal' | 'url' | 'drop'
type UrlKind = 'markdown' | 'bare'

function isAsciiWhitespace(ch: string): boolean {
  return ch === ' ' || (ch >= '\t' && ch <= '\r')
}

type HttpSchemeMatch = { kind: 'http' | 'https'; length: number } | { kind: 'partial' } | { kind: 'none' }

function matchHttpScheme(text: string, at: number): HttpSchemeMatch {
  const remaining = text.length - at
  const lower = text.slice(at, at + Math.min(remaining, 8)).toLowerCase()
  if (lower.startsWith('https://')) return { kind: 'https', length: 8 }
  if (lower.startsWith('http://')) return { kind: 'http', length: 7 }
  if (remaining < 8 && ('http://'.startsWith(lower) || 'https://'.startsWith(lower))) return { kind: 'partial' }
  return { kind: 'none' }
}

/**
 * O(N) streaming circuit breaker for runaway `http(s)://` URLs.
 *
 * A runaway link dest (periodic `search_web` redirect URL) makes DSH's
 * incremental Markdown parser re-parse a huge last line on every chunk, so
 * URLs are capped as soon as they exceed the limit: the link is closed with
 * `)` plus a truncation notice, and the rest of the URL is dropped without
 * buffering until its closing delimiter. Fenced code blocks and non-http
 * schemes (e.g. `data:image/`) are left untouched.
 */
export class StreamUrlCircuitBreaker {
  private mode: UrlMode = 'normal'
  private atLineStart = true
  private inFence = false
  private pendingBacktickFence = false
  private fenceChar = ''
  private fenceLen = 0
  // Non-fence line-start detection of an opening ``` / ~~~ fence.
  private lineIndent = 0
  private lineRunChar = ''
  private lineRun = 0
  // In-fence line-start detection of a matching closing fence.
  private closePhase: 0 | 1 | 2 = 0
  private closeIndent = 0
  private closeRun = 0
  // Current URL state.
  private urlKind: UrlKind = 'bare'
  private urlAngle = false
  private urlLen = 0
  private urlPrefix = ''
  private urlGrounding: 0 | 1 | 2 = 0
  private urlParenDepth = 0
  private urlEscaped = false
  private dropKind: UrlKind = 'bare'
  private dropAngle = false
  private dropParenDepth = 0
  private dropEscaped = false
  // Incomplete `h` / `http:/` tail held at a chunk boundary.
  private schemeBuf = ''
  /** Last 3 emitted chars, used to recognise `](` / `](<` before a URL. */
  private tail = ''

  feed(chunk: string): string {
    if (!chunk) return ''
    const text = this.schemeBuf + chunk
    this.schemeBuf = ''
    const out: string[] = []
    let i = 0
    while (i < text.length) {
      if (this.mode === 'url') {
        i = this.consumeUrl(text, i, out)
      } else if (this.mode === 'drop') {
        i = this.consumeDrop(text, i, out)
      } else if (this.pendingBacktickFence) {
        i = this.consumePendingBacktickFence(text, i, out)
      } else if (this.inFence) {
        i = this.atLineStart ? this.consumeFenceLineStart(text, i, out) : this.consumeFenceBody(text, i, out)
      } else if (this.atLineStart) {
        i = this.consumeLineStart(text, i, out)
      } else {
        i = this.consumeNormal(text, i, out)
      }
    }
    return out.join('')
  }

  /** Emit any held scheme prefix without resetting URL/drop state (for interleaved steps). */
  flushPendingScheme(): string {
    if (this.schemeBuf === '') return ''
    const out: string[] = []
    this.emit(out, this.schemeBuf)
    this.schemeBuf = ''
    return out.join('')
  }

  /** Emit any held scheme prefix and reset all per-stream state. */
  flush(): string {
    const out: string[] = []
    if (this.schemeBuf !== '') {
      this.emit(out, this.schemeBuf)
      this.schemeBuf = ''
    }
    this.reset()
    return out.join('')
  }

  reset(): void {
    this.mode = 'normal'
    this.atLineStart = true
    this.inFence = false
    this.pendingBacktickFence = false
    this.fenceChar = ''
    this.fenceLen = 0
    this.lineIndent = 0
    this.lineRunChar = ''
    this.lineRun = 0
    this.resetClose()
    this.urlKind = 'bare'
    this.urlAngle = false
    this.urlLen = 0
    this.urlPrefix = ''
    this.urlGrounding = 0
    this.urlParenDepth = 0
    this.urlEscaped = false
    this.dropKind = 'bare'
    this.dropAngle = false
    this.dropParenDepth = 0
    this.dropEscaped = false
    this.schemeBuf = ''
    this.tail = ''
  }

  private resetClose(): void {
    this.closePhase = 0
    this.closeIndent = 0
    this.closeRun = 0
  }

  private enterLineStart(): void {
    this.atLineStart = true
    this.lineIndent = 0
    this.lineRun = 0
    this.lineRunChar = ''
  }

  private emit(out: string[], s: string): void {
    out.push(s)
    this.tail = s.length >= 3 ? s.slice(-3) : (this.tail + s).slice(-3)
  }

  private consumeLineStart(text: string, i: number, out: string[]): number {
    const ch = text[i]
    if (this.lineRun === 0) {
      if (ch === ' ' && this.lineIndent < 3) {
        this.lineIndent++
        this.emit(out, ch)
        return i + 1
      }
      if (ch === '`' || ch === '~') {
        this.lineRunChar = ch
        this.lineRun = 1
        this.emit(out, ch)
        return i + 1
      }
      this.lineIndent = 0
      this.atLineStart = false
      return i
    }
    if (ch === this.lineRunChar) {
      this.lineRun++
      this.emit(out, ch)
      return i + 1
    }
    this.lineIndent = 0
    if (this.lineRun >= 3) {
      if (this.lineRunChar === '`') {
        // CommonMark §4.5: backtick fence info strings cannot contain backticks
        // (e.g. ```txt``` at line start is an inline code span, not an open fence).
        this.pendingBacktickFence = true
        this.fenceChar = '`'
        this.fenceLen = this.lineRun
      } else {
        this.inFence = true
        this.fenceChar = this.lineRunChar
        this.fenceLen = this.lineRun
      }
      this.lineRun = 0
      this.lineRunChar = ''
      this.resetClose()
      this.atLineStart = false
      return i
    }
    this.lineRun = 0
    this.lineRunChar = ''
    this.atLineStart = false
    return i
  }

  private consumeFenceLineStart(text: string, i: number, out: string[]): number {
    while (i < text.length) {
      const ch = text[i]
      if (this.closePhase === 0) {
        if (ch === ' ' && this.closeIndent < 3) {
          this.closeIndent++
          this.emit(out, ch)
          i++
          continue
        }
        if (this.fenceChar !== '' && ch === this.fenceChar) {
          this.closePhase = 1
          this.closeRun = 1
          this.emit(out, ch)
          i++
          continue
        }
        this.atLineStart = false
        return i
      }
      if (this.closePhase === 1) {
        if (this.fenceChar !== '' && ch === this.fenceChar) {
          this.closeRun++
          this.emit(out, ch)
          i++
          continue
        }
        if (this.closeRun >= this.fenceLen) {
          if (ch === ' ' || ch === '\t' || ch === '\r') {
            this.closePhase = 2
            this.emit(out, ch)
            i++
            continue
          }
          if (ch === '\n') {
            this.emit(out, ch)
            this.inFence = false
            this.enterLineStart()
            this.resetClose()
            return i + 1
          }
        }
        this.atLineStart = false
        return i
      }
      if (ch === ' ' || ch === '\t' || ch === '\r') {
        this.emit(out, ch)
        i++
        continue
      }
      if (ch === '\n') {
        this.emit(out, ch)
        this.inFence = false
        this.enterLineStart()
        this.resetClose()
        return i + 1
      }
      this.atLineStart = false
      return i
    }
    return i
  }

  private consumePendingBacktickFence(text: string, i: number, out: string[]): number {
    const start = i
    while (i < text.length) {
      const ch = text.charAt(i)
      if (ch === '`') {
        // Inline code span (not a fenced block); resume normal scanning after `\``.
        this.emit(out, text.slice(start, i + 1))
        this.pendingBacktickFence = false
        this.fenceChar = ''
        this.fenceLen = 0
        return i + 1
      }
      if (ch === '\n') {
        this.emit(out, text.slice(start, i + 1))
        this.pendingBacktickFence = false
        this.inFence = true
        this.enterLineStart()
        this.resetClose()
        return i + 1
      }
      i++
    }
    if (i > start) this.emit(out, text.slice(start, i))
    return i
  }

  private consumeFenceBody(text: string, i: number, out: string[]): number {
    const nl = text.indexOf('\n', i)
    if (nl < 0) {
      this.emit(out, text.slice(i))
      return text.length
    }
    this.emit(out, text.slice(i, nl + 1))
    this.enterLineStart()
    this.resetClose()
    return nl + 1
  }

  private consumeNormal(text: string, i: number, out: string[]): number {
    if (text[i] === '\n') {
      this.emit(out, '\n')
      this.enterLineStart()
      return i + 1
    }
    const start = i
    while (i < text.length) {
      const ch = text.charAt(i)
      if (ch === '\n' || ch === 'h' || ch === 'H') break
      i++
    }
    if (i > start) this.emit(out, text.slice(start, i))
    if (i >= text.length) return i
    if (text[i] === '\n') {
      this.emit(out, '\n')
      this.enterLineStart()
      return i + 1
    }
    const scheme = matchHttpScheme(text, i)
    if (scheme.kind === 'none') {
      this.emit(out, text.charAt(i))
      return i + 1
    }
    if (scheme.kind === 'partial') {
      this.schemeBuf = text.slice(i)
      return text.length
    }
    const kind: UrlKind = this.tail.endsWith('](') || this.tail.endsWith('](<') ? 'markdown' : 'bare'
    this.urlKind = kind
    this.urlAngle = kind === 'markdown' && this.tail.endsWith('](<')
    this.urlLen = scheme.length
    this.urlPrefix = text.slice(i, i + scheme.length).toLowerCase()
    this.urlGrounding = 0
    this.urlParenDepth = 0
    this.urlEscaped = false
    this.emit(out, text.slice(i, i + scheme.length))
    this.mode = 'url'
    return i + scheme.length
  }

  private consumeUrl(text: string, i: number, out: string[]): number {
    const ch = text.charAt(i)
    const isEsc = !this.urlAngle && this.urlEscaped
    const isParenClose = !this.urlAngle && !isEsc && ch === ')'
    if (isAsciiWhitespace(ch) || (this.urlAngle && ch === '>') || (isParenClose && this.urlParenDepth === 0)) {
      this.emit(out, ch)
      if (ch === '\n') this.enterLineStart()
      this.mode = 'normal'
      this.urlKind = 'bare'
      this.urlAngle = false
      this.urlParenDepth = 0
      this.urlEscaped = false
      return i + 1
    }
    const limit = this.urlGrounding === 1 ? GROUNDING_URL_MAX_LENGTH : STREAMED_URL_MAX_LENGTH
    if (this.urlLen >= limit) {
      this.truncateCurrentUrl(out)
      return i
    }
    if (!this.urlAngle) {
      if (isEsc) {
        this.urlEscaped = false
      } else if (ch === '\\') {
        this.urlEscaped = true
      } else if (ch === '(') {
        this.urlParenDepth++
      } else if (ch === ')' && this.urlParenDepth > 0) {
        this.urlParenDepth--
      }
    }
    if (this.urlGrounding !== 1 && this.urlPrefix.length < URL_PREFIX_SCAN_LENGTH) {
      this.urlPrefix += ch.toLowerCase()
      if (this.urlPrefix.includes(GROUNDING_URL_MARKER)) this.urlGrounding = 1
      else if (this.urlPrefix.length >= URL_PREFIX_SCAN_LENGTH) this.urlGrounding = 2
    }
    this.urlLen++
    this.emit(out, ch)
    return i + 1
  }

  private truncateCurrentUrl(out: string[]): void {
    if (this.urlKind === 'markdown') this.emit(out, this.urlAngle ? '>)' : ')')
    this.emit(out, URL_TRUNCATED_NOTICE)
    this.dropKind = this.urlKind
    this.dropAngle = this.urlAngle
    this.dropParenDepth = this.urlParenDepth
    this.dropEscaped = this.urlEscaped
    this.mode = 'drop'
    this.urlKind = 'bare'
    this.urlAngle = false
    this.urlLen = 0
    this.urlPrefix = ''
    this.urlGrounding = 0
    this.urlParenDepth = 0
    this.urlEscaped = false
  }

  private consumeDrop(text: string, i: number, out: string[]): number {
    while (i < text.length) {
      const ch = text.charAt(i++)
      const ws = isAsciiWhitespace(ch)
      if (this.dropKind === 'markdown') {
        // Swallow the original closing delimiter; our synthetic `)` already closed the link.
        if (this.dropAngle) {
          if (ch === '>') {
            this.dropAngle = false
            continue
          }
          if (!ws) continue
        } else if (this.dropEscaped && !ws) {
          this.dropEscaped = false
          continue
        } else if (!ws && ch === '\\') {
          this.dropEscaped = true
          continue
        } else if (ch === '(') {
          this.dropParenDepth++
          continue
        } else if (ch === ')') {
          if (this.dropParenDepth > 0) {
            this.dropParenDepth--
            continue
          }
          this.mode = 'normal'
          this.dropKind = 'bare'
          this.dropParenDepth = 0
          this.dropEscaped = false
          return i
        } else if (!ws) {
          continue
        }
      } else if (this.dropEscaped && !ws) {
        this.dropEscaped = false
        continue
      } else if (!ws && ch === '\\') {
        this.dropEscaped = true
        continue
      } else if (ch === '(') {
        this.dropParenDepth++
        continue
      } else if (ch === ')' && this.dropParenDepth > 0) {
        this.dropParenDepth--
        continue
      } else if (!ws && ch !== ')') {
        continue
      }
      this.emit(out, ch)
      if (ch === '\n') this.enterLineStart()
      this.mode = 'normal'
      this.dropKind = 'bare'
      this.dropAngle = false
      this.dropParenDepth = 0
      this.dropEscaped = false
      return i
    }
    return i
  }
}

/** Stateless one-shot pass for cumulative snapshots. */
export function sanitizeStreamedUrls(text: string): string {
  if (!text) return text
  const breaker = new StreamUrlCircuitBreaker()
  return breaker.feed(text) + breaker.flush()
}

/** Per-step pool of streaming URL circuit breakers (fragment path only). */
export class StreamUrlBreakerPool {
  private readonly breakers = new Map<string, StreamUrlCircuitBreaker>()
  private activeKey: string | null = null

  get activeStepKey(): string | null { return this.activeKey }

  feed(stepKey: string, text: string): string {
    if (text === '') return ''
    const prevKey = this.activeKey
    const prefix = prevKey !== null && prevKey !== stepKey ? (this.breakers.get(prevKey)?.flushPendingScheme() ?? '') : ''
    let breaker = this.breakers.get(stepKey)
    if (!breaker) {
      if (this.breakers.size >= 32) {
        const oldest = this.breakers.keys().next().value
        if (oldest !== undefined) this.breakers.delete(oldest)
      }
      breaker = new StreamUrlCircuitBreaker()
      this.breakers.set(stepKey, breaker)
    }
    this.activeKey = stepKey
    return prefix + breaker.feed(text)
  }

  flushActive(): string {
    const key = this.activeKey
    if (key === null) return ''
    this.activeKey = null
    const breaker = this.breakers.get(key)
    this.breakers.delete(key)
    return breaker ? breaker.flush() : ''
  }

  drop(stepKey: string): void {
    if (this.activeKey === stepKey) this.activeKey = null
    this.breakers.delete(stepKey)
  }

  clear(): void {
    this.activeKey = null
    this.breakers.clear()
  }
}

export interface PendingFragmentState {
  warn: string
  embed: string
  link: string
  leadingWs: string
}

export function clearPendingFragments(s: PendingFragmentState): void {
  s.warn = ''; s.embed = ''; s.link = ''; s.leadingWs = ''
}
