import { plannedWatermarks } from '../../provider/system-budget.ts'
import { sourceKindRulesOf } from '../../common/source-kinds.ts'
import { lastHistoryIndex } from '../../provider/history-boundary.ts'
// Rebuilding a session agy can no longer find.
//
// A stale session id must never be silently replaced by an empty one: the new
// session is created with the same ADR-7 history digest the first-turn path
// uses, and the conversation is told why the context looks new. Split out of
// run-attempt.ts to keep that file inside the module size budget.
import { resolveModelSlug } from '../../domain/models/parse.ts'
import type { AttemptDeps, AttemptInput } from '../../provider/attempt.ts'
import { deliverContext } from '../../provider/context-delivery.ts'
import { buildDigest, utf8Bytes, wrapLiveRequest } from '../../provider/prompt-text.ts'
import type { AcpProcess } from './client.ts'
import { mergeAddDirs } from './turn-format.ts'
import { AcpSessionHandoffError } from './session-handoff.ts'
import type { AcpStdioMcpServer } from './session-ops.ts'

/**
 * Rebuild the ACP session from the conversation history.
 *
 * The stored binding pointed at the session agy just told us it cannot find, so
 * it is cleared first: leaving it there would make the CLI fallback spawn with a
 * dead `--conversation` argument and let finalize keep the old sentImageIds.
 */
export async function rebuildAcpSession(opts: {
  deps: AttemptDeps
  input: AttemptInput
  proc: AcpProcess
  previousSid: string
  onOpening?: (sid: string, rebuilding: boolean) => void
  workspaceRoot: string
  openedCwd?: string
  mcpServers?: readonly AcpStdioMcpServer[]
}): Promise<{ sid: string; prompt: string }> {
  const { deps, input, proc, previousSid, workspaceRoot } = opts
  deps.log?.(`acp session ${previousSid} could not be restored — rebuilding with a full history digest`)
  try {
    deps.store.delete(input.sessionAccountKey)
  } catch {
    // a store that refuses the delete must not block the rebuild
  }
  input.binding = undefined
  input.systemWatermarks = undefined
  deps.appendAcpNotice?.(input.sessionKey, {
    kind: 'acp-reset',
    text:
      '原常驻会话已重置（agy 侧已找不到该会话），已自动携历史上下文重建新会话。' +
      '\nThe persistent ACP session was reset; a new one was created with the conversation history carried over.',
  })
  const previousDirs = input.addDirs
  if (input.freshPromptPlan) {
    const fresh = await input.freshPromptPlan()
    Object.assign(input, {
      prompt: fresh.prompt, addDirs: fresh.addDirs, stagedImages: fresh.stagedImages,
      newlySentImageIds: fresh.newlySentImageIds,
      systemWatermarks: plannedWatermarks(fresh),
    })
  } else {
    await restoreDigest(input)
  }
  let sid = previousSid
  const cwdChanged = opts.openedCwd !== undefined && opts.openedCwd !== workspaceRoot
  if (cwdChanged || input.addDirs.some(dir => !previousDirs.includes(dir))) {
    // Close the abandoned initial session before reopening with expanded addDirs.
    if (proc.closeSessionConfirmed) {
      if (!await proc.closeSessionConfirmed(previousSid)) throw new AcpSessionHandoffError('Rebuild close unconfirmed')
    } else await proc.closeSession?.(previousSid)
    const reopened = await proc.openSession({
      cwd: workspaceRoot,
      addDirs: mergeAddDirs(input.addDirs, input.cfg.addDirs),
      ...(opts.onOpening ? { onOpening: opts.onOpening } : {}),
      ...(opts.mcpServers ? { mcpServers: opts.mcpServers } : {}),
      model: resolveModelSlug(input.activeModel || input.cfg.defaultModel),
      ...(input.effort ? { effort: input.effort } : {}),
      mode: input.permissionMode,
      ...(input.systemPromptAppend ? { systemPromptAppend: input.systemPromptAppend } : {}),
    })
    sid = reopened.sessionId
  }
  return { sid, prompt: input.prompt }
}

async function restoreDigest(input: AttemptInput): Promise<void> {
  const { cfg } = input
  const sourceRules = sourceKindRulesOf(cfg)
  const history = input.messages.slice(0, lastHistoryIndex(input.messages, sourceRules) + 1)
  const digest = buildDigest(history, 0, cfg.contextTransferMaxChars, {
    maxBytes: cfg.contextTransferFileMaxBytes,
    maxLineBytes: 40_000,
    includeTaskLine: false,
    ...(sourceRules ? { sourceRules } : {}),
  })
  const extraDirs: string[] = []
  const liveWrapped = wrapLiveRequest(input.prompt)
  const delivered = digest === ''
    ? ''
    : await deliverContext(digest, input.sessionKey, extraDirs, cfg, { liveRequestBytes: utf8Bytes(liveWrapped) })
  if (delivered) input.prompt = liveWrapped + delivered
  input.addDirs = [...input.addDirs, ...extraDirs]
}
