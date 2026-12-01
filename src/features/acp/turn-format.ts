// Small pure formatting and staging helpers for one ACP turn.
import { readFile } from 'node:fs/promises'

/**
 * How long we watch a fresh ACP turn for its first event before handing the
 * recording back to the caller. A turn that dies without emitting anything is
 * the signature of a transport that is up but cannot reach Google; waiting for
 * the whole idle budget first would make the CLI fallback feel like a hang.
 */
export const FIRST_OUTPUT_GATE_MS = 20_000

/** First non-empty line of a payload, bounded for a one-line failure message. */
export function firstLine(text: string): string {
  const line = text.split('\n').find((l) => l.trim() !== '')
  return (line ?? text).trim().slice(0, 240)
}

/** Read staged image files into ACP inline base64 blocks under `maxBytes`. */
export async function loadInlineAcpImages(
  supported: boolean,
  staged: readonly { path: string; mediaType: string }[] | undefined,
  maxBytes: number,
): Promise<Array<{ data: string; mimeType: string }>> {
  const out: Array<{ data: string; mimeType: string }> = []
  if (!supported || !staged || staged.length === 0) return out
  for (const img of staged) {
    try {
      const buf = await readFile(img.path)
      if (buf.length > 0 && buf.length <= maxBytes) {
        out.push({ data: buf.toString('base64'), mimeType: img.mediaType })
      }
    } catch {
      // keep path-based fallback already in prompt
    }
  }
  return out
}