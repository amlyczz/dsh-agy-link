// Markdown image matching for DSH's failed-image alt spans (issue #369).
// Supports CommonMark angle-bracket destinations (including spaces) and the
// leading-slash Windows drive form AGY emits (`</D:/...>` / `/D:/...`).
export interface LocalImageRef {
  alt: string
  target: string
}

const IMAGE_RE = /!\[([^\n]*?)\]\((?:<([^>\r\n]+)>|([^\s)]+))\)/g
const LOCAL_IMAGE_TARGET_RE =
  /^(?:file:\/\/\/?|file:\/\/|[A-Za-z]:[\\/]|\/home\/|\/mnt\/[a-zA-Z]\/|\\\\wsl\.localhost\\|\/[A-Za-z]:)/

export function localImageMatches(mdText: string): LocalImageRef[] {
  const matches: LocalImageRef[] = []
  IMAGE_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = IMAGE_RE.exec(mdText)) !== null) {
    const target = (m[2] ?? m[3] ?? '').trim()
    if (target === '' || !LOCAL_IMAGE_TARGET_RE.test(target)) continue
    matches.push({ alt: m[1] ?? '', target })
  }
  return matches
}

/**
 * Pick the local image for one rendered alt span. DSH 0.3's failed-image
 * fallback renders `${localized failed label} · ${alt}`, so an exact match is
 * tried first and then the suffix after the last middle dot.
 */
export function pickLocalImage(
  matches: readonly LocalImageRef[],
  spanText: string,
  index: number,
): LocalImageRef | null {
  const exact = matches.find((im) => im.alt.trim() === spanText)
  if (exact) return exact
  const sep = spanText.lastIndexOf('·')
  if (sep >= 0) {
    const suffix = spanText.slice(sep + 1).trim()
    const fallback = matches.find((im) => im.alt.trim() === suffix)
    if (fallback) return fallback
  }
  return matches[index] ?? null
}
