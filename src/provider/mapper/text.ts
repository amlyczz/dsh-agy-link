// Text streaming helpers: suffix-delta accumulation and local-image URL rewrite.
import { isAgyFailureBanner, isAgyQuotaBannerLine } from '../../common/types.ts'

/** Suffix-delta: emit only what grew; fall back to a newline + full text. */
export function suffixDelta(prev: string, next: string): string {
  if (next === prev) return ''
  if (prev === '') return next
  if (next.startsWith(prev)) return next.slice(prev.length)
  return '\n' + next
}

/** Rewrite local image paths and file:// URLs to point to the local media route. */
export function rewriteImageMarkdown(text: string, mediaBaseUrl?: string): string {
  if (!mediaBaseUrl || !text) return text
  return text.replace(
    /!\[(.*?)\]\((file:\/\/\/[^\s)]+|file:\/\/[^\s)]+|[A-Za-z]:[\\/][^\s)]+|\/home\/[^\s)]+|\/mnt\/[a-zA-Z]\/[^\s)]+|\\\\wsl\.localhost\\[^\s)]+)\)/g,
    (_match, alt, target) => {
      const cleanTarget = target.trim()
      const mediaUrl = `${mediaBaseUrl}?path=${encodeURIComponent(cleanTarget)}`
      return `![${alt}](${mediaUrl})`
    },
  )
}

/** Rewrite `<agent-embed src="...">` tags into embed widget links that the DSH client upgrades to sandboxed iframes. */
export function rewriteAgentEmbeds(text: string, embedBaseUrl?: string): string {
  if (!text || !/<agent-embed\b/i.test(text)) return text
  const base = embedBaseUrl || '/plugins/agy-link/embed'
  return text.replace(
    /<agent-embed\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>(?:\s*<\/agent-embed>)?/gi,
    (_match, rawSrc: string) => {
      const cleanSrc = rawSrc.trim()
      if (cleanSrc === '') return ''
      const withoutScheme = cleanSrc.replace(/^file:\/+/i, '')
      const label = withoutScheme.split(/[/\\?#]/).filter(Boolean).pop() || 'widget.html'
      const embedUrl = `${base}?path=${encodeURIComponent(cleanSrc)}&agy_embed=1`
      return `\n\n[Widget: ${label}](${embedUrl})\n\n`
    },
  )
}

/**
 * Split a streaming text chunk so an incomplete `<agent-embed ...>` tag
 * straddling chunk boundaries is held back in `pending` until completed or
 * flushed at block end.
 */
export function splitPendingEmbedFragment(text: string): { ready: string; pending: string } {
  const lastLt = text.lastIndexOf('<')
  if (lastLt < 0) return { ready: text, pending: '' }
  const tail = text.slice(lastLt)
  const lower = tail.toLowerCase()
  const openTag = '<agent-embed'
  if (lower.length < openTag.length) {
    if (openTag.startsWith(lower)) {
      return { ready: text.slice(0, lastLt), pending: tail }
    }
    return { ready: text, pending: '' }
  }
  if (/^<agent-embed(?=[\s>\/]|$)/i.test(tail)) {
    const gt = tail.indexOf('>')
    if (gt < 0) {
      return { ready: text.slice(0, lastLt), pending: tail }
    }
    if (tail[gt - 1] === '/') {
      return { ready: text, pending: '' }
    }
    const afterGt = tail.slice(gt + 1)
    if (!/<\/agent-embed>/i.test(afterGt) && '</agent-embed>'.startsWith(afterGt.trim().toLowerCase())) {
      return { ready: text.slice(0, lastLt), pending: tail }
    }
  }
  return { ready: text, pending: '' }
}

/** Normalize Markdown file links: strip file:/// prefix so DSH's native markdown compiler treats them as local files and opens them in the native right sidebar. */
/**
 * Hold an unterminated Markdown link across stream chunks (issue #202).
 *
 * DSH refuses the `file:` scheme, so `normalizeFileLinks()` rewrites
 * `[label](file:///p)` to `[label](/p)` before it reaches the renderer. That
 * rewrite needs the WHOLE link: when a chunk boundary falls inside
 * `[label](file:///...`, the fragment is not a link yet, the rewrite misses it,
 * and the reply shows plain text instead of a blue file link. Hold the tail
 * until the closing `)` arrives.
 *
 * Bounded on purpose: a lone `[` far from the tail is emitted rather than
 * buffered for ever (a reply may legitimately contain `[` without a link).
 */
export function splitPendingMarkdownLink(text: string): { ready: string; pending: string } {
  const open = text.lastIndexOf('](')
  if (open < 0) return { ready: text, pending: '' }
  if (text.indexOf(')', open + 2) >= 0) return { ready: text, pending: '' }
  const labelStart = text.lastIndexOf('[', open)
  if (labelStart < 0) return { ready: text, pending: '' }
  if (text.length - labelStart > 4096) return { ready: text, pending: '' }
  return { ready: text.slice(0, labelStart), pending: text.slice(labelStart) }
}

export function normalizeFileLinks(text: string): string {
  if (!text) return text
  const rewritten = text.replace(
    /(^|[^\!])\[([^\]]+)\]\((file:\/\/\/[^\s)]+|file:\/\/[^\s)]+)\)/g,
    (_, prefix, label, url) => {
      let target = url.trim()
      if (target.startsWith('file://')) {
        target = target.slice(7)
        if (/^\/[A-Za-z]:/.test(target)) {
          target = target.slice(1)
        }
      }
      target = target.replace(/\\/g, '/')
      return `${prefix}[${label}](${target})`
    },
  )
  // Windows hybrid destinations: `<...>` angle brackets (which may contain
  // spaces) and bare destinations, for links AND images, lose only the leading
  // slash in front of the drive letter (issue #369).
  return rewritten
    .replace(/(!?\[[^\]\n]*\]\()<(\/+)([A-Za-z]:[^>\n]*)>(\))/g, (_, head, _slashes, dest, tail) => `${head}<${dest}>${tail}`)
    .replace(/(!?\[[^\]\n]*\]\()(\/+)([A-Za-z]:[^\s)\n]+)(\))/g, (_, head, _slashes, dest, tail) => `${head}${dest}${tail}`)
}

/**
 * Strip leaked `agy` internal retry / output-token-limit auto-continuation
 * notices that occasionally bleed into assistant text streams:
 *  - `⚠ API error (attempt N)...` / `⚠️ API error (attempt N)...`
 *  - 3-line output-token-limit continuation preamble (`Your previous response
 *    was cut off because it exceeded the output token limit...` + continuation
 *    directive + `Retries remaining: N`)
 */
export function stripAgyInternalNoise(text: string): string {
  if (!text) return text
  let out = text
  // 1. Leaked `⚠ API error (attempt N)...` retry banners
  out = out.replace(/(?:^|\r?\n)[ \t]*⚠\uFE0F?[ \t]*API error \(attempt \d+\)[^\r\n]*(?=\r?\n|$)/gi, '')
  // 2. Output-token-limit auto-continuation 3-line block (or single-line variants)
  out = out.replace(
    /(?:^|\r?\n)[ \t]*Your previous response was cut off because it exceeded the output token limit[^\r\n]*(?:\r?\n[ \t]*(?:Please continue|Continue directly|Resume directly|Continue from where you left off)[^\r\n]*)?(?:\r?\n[ \t]*Retries remaining:[ \t]*\d+[^\r\n]*)?(?=\r?\n|$)/gi,
    '',
  )
  out = out.replace(/(?:^|\r?\n)[ \t]*Retries remaining:[ \t]*\d+[ \t]*(?=\r?\n|$)/gi, '')
  if (out !== text) {
    out = out.replace(/^\r?\n+/, '').replace(/\n{3,}/g, '\n\n')
  }
  return out
}

/** Hold back an incomplete trailing `⚠` line across streaming chunk boundaries. */
export function splitPendingWarn(text: string): { ready: string; pending: string } {
  if (text === '' || text.endsWith('\n')) return { ready: text, pending: '' }
  const nl = text.lastIndexOf('\n')
  const tail = nl >= 0 ? text.slice(nl + 1) : text
  if (/^\s*⚠/.test(tail) && tail.length <= 320) {
    return { ready: nl >= 0 ? text.slice(0, nl + 1) : '', pending: tail }
  }
  return { ready: text, pending: '' }
}

/** Strip standalone `⚠ <hard quota>` or agy failure banner lines emitted inside assistant text. */
export function stripQuotaBannerLines(text: string): string {
  if (!text.includes('⚠') && !isAgyFailureBanner(text)) return text
  if (isAgyFailureBanner(text)) return ''
  const parts = text.split(/(\r?\n)/)
  let out = ''
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i] ?? ''
    const sep = parts[i + 1] ?? ''
    if (isAgyQuotaBannerLine(line) || isAgyFailureBanner(line)) continue
    out += line + sep
  }
  return out
}

export const stripAgyBannerLines = stripQuotaBannerLines
