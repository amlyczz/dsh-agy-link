// Duration parsing for the CLI's own `--print-timeout` budget.
//
// Kept out of `config.ts` so the config module stays inside the size budget and
// the parser can be tested/used without loading every config layer.

/**
 * Parse an agy `--print-timeout` value (`60m`, `2h`, `3600s`, `500ms`, or a bare
 * minute number) into rounded-up minutes, falling back to `fallbackMs`.
 */
export function parsePrintTimeoutMinutes(
  raw: string | undefined,
  fallbackMs = 3_600_000,
  defaultMinutes = 60,
): number {
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase()
    if (s !== '') {
      if (/^\d+(?:\.\d+)?$/.test(s)) {
        const mins = Number(s)
        if (Number.isFinite(mins) && mins > 0) return Math.max(1, Math.ceil(mins))
      }
      const tokenRe = /(\d+(?:\.\d+)?)(ms|h|m|s)/g
      let totalMs = 0
      let matchedLen = 0
      for (const m of s.matchAll(tokenRe)) {
        matchedLen += m[0].length
        const n = Number(m[1])
        const u = m[2]
        if (!Number.isFinite(n)) continue
        if (u === 'h') totalMs += n * 3_600_000
        else if (u === 'm') totalMs += n * 60_000
        else if (u === 's') totalMs += n * 1_000
        else if (u === 'ms') totalMs += n
      }
      if (matchedLen === s.length && totalMs > 0) {
        return Math.max(1, Math.ceil(totalMs / 60_000))
      }
    }
  }
  if (Number.isFinite(fallbackMs) && fallbackMs > 0) {
    return Math.max(1, Math.ceil(fallbackMs / 60_000))
  }
  return defaultMinutes
}
