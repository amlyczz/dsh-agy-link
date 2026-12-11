// Mirror tool callId encoding/decoding shared by recording and provider spans.

/** Prefix every mirrored agy tool callId carries; continuation detection key. */
export const AGY_CALL_PREFIX = 'agytc-'

/** Mint the callId for one recorded tool event. */
export function mirrorCallId(runId: string, eventIndex: number): string {
  return AGY_CALL_PREFIX + runId + '-' + String(eventIndex)
}

/** Parse a callId back into its run coordinates; null when not ours. */
export function parseMirrorCallId(callId: string): { runId: string; eventIndex: number } | null {
  if (!callId.startsWith(AGY_CALL_PREFIX)) return null
  const rest = callId.slice(AGY_CALL_PREFIX.length)
  // Bridge lifecycle calls (agytc-bridge-goal-..., agytc-bridge-plan-...) are
  // never mirror tool steps even when their trailing suffix happens to be numeric.
  if (rest.startsWith('bridge-')) return null
  // Strip any collision-disambiguation suffix (#toolName) before extracting coordinates
  const hashIdx = rest.indexOf('#')
  const baseRest = hashIdx >= 0 ? rest.slice(0, hashIdx) : rest
  // runId is a uuid (hyphens included), so split from the RIGHT: the last
  // hyphen separates the event index.
  const idx = baseRest.lastIndexOf('-')
  if (idx <= 0) return null
  const runId = baseRest.slice(0, idx)
  const n = Number(baseRest.slice(idx + 1))
  if (!Number.isSafeInteger(n) || n < 0) return null
  return { runId, eventIndex: n }
}
