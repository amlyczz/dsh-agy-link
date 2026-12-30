// Markdown image matching for DSH's failed-image alt spans (issue #369).
// Supports CommonMark angle-bracket destinations (including spaces), the
// leading-slash Windows drive form AGY emits (`</D:/...>` / `/D:/...`), and
// `/plugins/agy-link/media?path=...` URLs rewritten by the host when an initial
// loopback request fails (e.g. desktop `dsh-app://` 401 or remote tunnel) before
// origin rewriting runs.
export interface LocalImageRef {
  alt: string
  target: string
  rawTarget?: string
}

const IMAGE_RE = /!\[([^\n]*?)\]\((?:<([^>\r\n]+)>|([^\s)]+))\)/g
const LOCAL_IMAGE_TARGET_RE =
  /^(?:file:\/\/\/?|file:\/\/|[A-Za-z]:[\\/]|\/home\/|\/mnt\/[a-zA-Z]\/|\\\\wsl\.localhost\\|\/[A-Za-z]:)/
const MEDIA_ROUTE_PATH_RE = /\/plugins\/agy-link\/media\/?$/

function extractMediaRoutePath(target: string): string | null {
  if (!target.includes('/plugins/agy-link/media')) return null
  try {
    const url = new URL(target, 'http://localhost')
    if (!MEDIA_ROUTE_PATH_RE.test(url.pathname)) return null
    const rawPath = (url.searchParams.get('path') ?? url.searchParams.get('url') ?? '').trim()
    return rawPath === '' ? null : rawPath
  } catch {
    return null
  }
}

export function localImageMatches(mdText: string): LocalImageRef[] {
  const matches: LocalImageRef[] = []
  IMAGE_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = IMAGE_RE.exec(mdText)) !== null) {
    const target = (m[2] ?? m[3] ?? '').trim()
    if (target === '') continue
    if (LOCAL_IMAGE_TARGET_RE.test(target)) {
      matches.push({ alt: m[1] ?? '', target })
      continue
    }
    const mediaPath = extractMediaRoutePath(target)
    if (mediaPath !== null) {
      matches.push({ alt: m[1] ?? '', target: mediaPath, rawTarget: target })
    }
  }
  return matches
}

/**
 * Pick the local image for one rendered alt span. DSH 0.3's failed-image
 * fallback renders `${localized failed label} · ${alt}` (falling back to the
 * raw destination when `alt` is empty), so match alt text first, then target
 * URL/path, and finally fall back to positional index.
 */
export function pickLocalImage(
  matches: readonly LocalImageRef[],
  spanText: string,
  index: number,
): LocalImageRef | null {
  const matchByText = (candidate: string): LocalImageRef | undefined =>
    matches.find((im) => im.alt.trim() === candidate)
    ?? matches.find((im) => im.rawTarget === candidate || im.target === candidate)

  const exact = matchByText(spanText)
  if (exact) return exact
  const sep = spanText.lastIndexOf('·')
  if (sep >= 0) {
    const suffix = spanText.slice(sep + 1).trim()
    const fallback = matchByText(suffix)
    if (fallback) return fallback
  }
  return matches[index] ?? null
}
