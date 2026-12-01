// Small pure formatting and staging helpers for one ACP turn.
import { readFile } from 'node:fs/promises'
import type { AttemptDeps, AttemptInput } from '../../provider/attempt.ts'
import type { AcpProcess } from './client.ts'
import { describePermissionRequest, resolvePermissionOutcome } from './protocol.ts'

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

/** Merge trimmed, non-empty `--add-dir` / ACP `additionalDirectories` lists without duplicates. */
export function mergeAddDirs(...lists: ReadonlyArray<readonly string[] | undefined>): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const list of lists) {
    if (!list) continue
    for (const raw of list) {
      const s = raw.trim()
      if (s === '' || seen.has(s)) continue
      seen.add(s)
      out.push(s)
    }
  }
  return out
}

/**
 * Wire ACP `session/request_permission` callbacks into DSH's user-approval
 * service when running in interactive modes (`auto` / `accept-edits`).
 * Returns a cleanup callback to detach the handler once the turn ends.
 */
export function bindAcpPermissionBridge(
  proc: AcpProcess,
  sid: string,
  input: Pick<AttemptInput, 'permissionMode' | 'sessionKey' | 'signal' | 'isAux'>,
  deps: Pick<AttemptDeps, 'requestApproval' | 'log'>,
): () => void {
  if (
    input.isAux
    || !deps.requestApproval
    || (input.permissionMode !== 'auto' && input.permissionMode !== 'accept-edits')
    || input.sessionKey === ''
  ) {
    return () => {}
  }
  const requestApproval = deps.requestApproval
  return proc.setPermissionHandler(sid, async (params) => {
    const desc = describePermissionRequest(params)
    try {
      const outcome = await requestApproval({
        sessionKey: input.sessionKey,
        toolName: desc.toolName,
        ...(desc.callId ? { callId: desc.callId } : {}),
        ...(desc.reason ? { reason: desc.reason } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      })
      if (outcome === 'allowed-once') return resolvePermissionOutcome(params, 'allow')
      if (outcome === 'rejected') return resolvePermissionOutcome(params, 'deny')
      if (outcome === 'cancelled') return { outcome: 'cancelled' }
      // Headless / unavailable: defer to ACP client's synchronous fallback policy.
      return null
    } catch (e) {
      deps.log?.('acp approval bridge error: ' + String(e))
      return resolvePermissionOutcome(params, 'deny')
    }
  })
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