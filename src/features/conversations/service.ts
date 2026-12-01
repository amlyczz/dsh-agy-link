// Wrapper around `agy conversations <list|clean|compact>` (agy 1.5.20+).
// Lets users inspect multi-GB saved conversation disk usage, preview or prune
// stale conversations, and compact idle history directly from DSH.
import type { ManagedAccount } from '../../common/pool-types.ts'
import type { PluginConfig } from '../../common/types.ts'
import { probeProcess, type RunOutcome } from '../../runtime/agy/process.ts'
import { buildAgyEnv } from '../../runtime/net/account-env.ts'

export interface AgyConversationItem {
  id: string
  size: string
  modified: string
  status: string
  title: string
}

export interface AgyConversationListResult {
  ok: boolean
  totalCount: number
  totalSize: string
  items: AgyConversationItem[]
  raw: string
  error?: string
}

export interface AgyConversationActionResult {
  ok: boolean
  dryRun: boolean
  stdout: string
  stderr: string
  error?: string
}

export interface ConversationsRunnerDeps {
  bin: () => string | null
  cfg: () => PluginConfig
  resolveAccount?: (accountId?: string) => ManagedAccount | undefined
  run?: (bin: string, args: readonly string[], timeoutMs: number, env: NodeJS.ProcessEnv, preemptAutoUpdate: boolean) => Promise<RunOutcome>
}

const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
const SAFE_DURATION_RE = /^\d+(?:[smhdw])$/i
const SAFE_SIZE_RE = /^\d+(?:\.\d+)?(?:[KMGT]?B)$/i

export function isValidConversationId(id: string): boolean {
  return SAFE_ID_RE.test(id)
}

export function isValidDurationArg(val: string): boolean {
  return SAFE_DURATION_RE.test(val.trim())
}

export function isValidMinSizeArg(val: string): boolean {
  return SAFE_SIZE_RE.test(val.trim().replace(/\s+/g, ''))
}

/**
 * Parse `agy conversations list` tabular stdout:
 *   Saved conversations: 456 (total 3.03 GB)
 *
 *   ID                                    SIZE      MODIFIED          STATUS  TITLE
 *   d21f12a7-...                          329.7 MB  2026-11-28 17:15  idle    My Title
 */
export function parseConversationsList(stdout: string): { totalCount: number; totalSize: string; items: AgyConversationItem[] } {
  const lines = stdout.split(/\r?\n/)
  let totalCount = 0
  let totalSize = ''
  const items: AgyConversationItem[] = []
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (line === '') continue
    const summary = /^Saved conversations:\s*(\d+)(?:\s*\(total\s+([^)]+)\))?/i.exec(line)
    if (summary) {
      totalCount = Number(summary[1]) || 0
      totalSize = (summary[2] ?? '').trim()
      continue
    }
    if (/^ID\s+SIZE\s+MODIFIED\s+STATUS/i.test(line) || /^Showing\s+\d+\s+of\s+\d+/i.test(line)) {
      continue
    }
    const row = /^(\S+)\s+(\d+(?:\.\d+)?\s*[KMGT]?B)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(\S+)(?:\s+(.*))?$/i.exec(line)
    if (row) {
      items.push({
        id: row[1]!,
        size: row[2]!.replace(/\s+/g, ' ').trim(),
        modified: row[3]!.trim(),
        status: row[4]!.trim(),
        title: (row[5] ?? '').trim(),
      })
    }
  }
  if (totalCount === 0 && items.length > 0) totalCount = items.length
  return { totalCount, totalSize, items }
}

function buildEnv(deps: ConversationsRunnerDeps, accountId?: string): NodeJS.ProcessEnv {
  const account = deps.resolveAccount?.(accountId)
  return buildAgyEnv({
    ...(account ? { account } : {}),
    cfg: deps.cfg(),
    telemetryFlags: deps.cfg().disableTelemetry,
  })
}

async function execConversations(
  deps: ConversationsRunnerDeps,
  args: readonly string[],
  timeoutMs: number,
  accountId?: string,
): Promise<{ bin: string; res: RunOutcome } | { error: string }> {
  const bin = deps.bin()
  if (!bin) return { error: 'agy binary not found' }
  const env = buildEnv(deps, accountId)
  const runner = deps.run ?? ((b, a, t, e, p) => probeProcess(b, a, t, undefined, e, p))
  try {
    const res = await runner(bin, ['conversations', ...args], timeoutMs, env, deps.cfg().suppressAgyAutoUpdate)
    return { bin, res }
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) }
  }
}

export async function listAgyConversations(
  deps: ConversationsRunnerDeps,
  opts: { limit?: number; sort?: 'size' | 'age'; accountId?: string } = {},
): Promise<AgyConversationListResult> {
  const limit = opts.limit !== undefined && Number.isInteger(opts.limit) && opts.limit >= 0 && opts.limit <= 500 ? opts.limit : 50
  const sort = opts.sort === 'age' ? 'age' : 'size'
  const out = await execConversations(deps, ['list', '--limit', String(limit), '--sort', sort], 20_000, opts.accountId)
  if ('error' in out) {
    return { ok: false, totalCount: 0, totalSize: '', items: [], raw: '', error: out.error }
  }
  const { res } = out
  if (res.code !== 0 && res.stdout.trim() === '') {
    return {
      ok: false,
      totalCount: 0,
      totalSize: '',
      items: [],
      raw: res.stdout,
      error: res.stderrTail.trim() || `agy conversations list exited with code ${String(res.code)}`,
    }
  }
  const parsed = parseConversationsList(res.stdout)
  return { ok: true, ...parsed, raw: res.stdout }
}

export async function cleanAgyConversations(
  deps: ConversationsRunnerDeps,
  opts: {
    dryRun?: boolean
    keepRecent?: number
    minSize?: string
    olderThan?: string
    ids?: readonly string[]
    accountId?: string
  } = {},
): Promise<AgyConversationActionResult> {
  const dryRun = opts.dryRun !== false
  const args: string[] = ['clean']
  if (dryRun) args.push('--dry-run')
  else args.push('--yes')
  if (opts.keepRecent !== undefined) {
    if (!Number.isInteger(opts.keepRecent) || opts.keepRecent < 0 || opts.keepRecent > 10_000) {
      return { ok: false, dryRun, stdout: '', stderr: '', error: 'keepRecent must be an integer between 0 and 10000' }
    }
    args.push('--keep-recent', String(opts.keepRecent))
  }
  if (opts.minSize !== undefined && opts.minSize.trim() !== '') {
    const normalized = opts.minSize.trim().replace(/\s+/g, '')
    if (!isValidMinSizeArg(normalized)) {
      return { ok: false, dryRun, stdout: '', stderr: '', error: 'minSize must look like 50MB or 1GB' }
    }
    args.push('--min-size', normalized)
  }
  if (opts.olderThan !== undefined && opts.olderThan.trim() !== '') {
    const normalized = opts.olderThan.trim()
    if (!isValidDurationArg(normalized)) {
      return { ok: false, dryRun, stdout: '', stderr: '', error: 'olderThan must look like 30d, 2w, or 24h' }
    }
    args.push('--older-than', normalized)
  }
  const ids = (opts.ids ?? []).map((x) => x.trim()).filter(Boolean)
  for (const id of ids) {
    if (!isValidConversationId(id)) {
      return { ok: false, dryRun, stdout: '', stderr: '', error: `invalid conversation id: ${id}` }
    }
  }
  if (ids.length === 0 && !opts.olderThan && !opts.minSize && opts.keepRecent === undefined) {
    return { ok: false, dryRun, stdout: '', stderr: '', error: 'specify ids, olderThan, minSize, or keepRecent' }
  }
  args.push(...ids)
  const out = await execConversations(deps, args, 60_000, opts.accountId)
  if ('error' in out) return { ok: false, dryRun, stdout: '', stderr: '', error: out.error }
  const ok = out.res.code === 0
  return {
    ok,
    dryRun,
    stdout: out.res.stdout,
    stderr: out.res.stderrTail,
    ...(!ok ? { error: out.res.stderrTail.trim() || `agy conversations clean exited with code ${String(out.res.code)}` } : {}),
  }
}

export async function compactAgyConversations(
  deps: ConversationsRunnerDeps,
  opts: {
    dryRun?: boolean
    undo?: boolean
    deleteBackups?: boolean
    ids?: readonly string[]
    accountId?: string
  } = {},
): Promise<AgyConversationActionResult> {
  const dryRun = opts.dryRun === true
  const args: string[] = ['compact']
  if (dryRun) args.push('--dry-run')
  else args.push('--yes')
  if (opts.undo === true) args.push('--undo')
  if (opts.deleteBackups === true) args.push('--delete-backups')
  const ids = (opts.ids ?? []).map((x) => x.trim()).filter(Boolean)
  for (const id of ids) {
    if (!isValidConversationId(id)) {
      return { ok: false, dryRun, stdout: '', stderr: '', error: `invalid conversation id: ${id}` }
    }
  }
  args.push(...ids)
  const out = await execConversations(deps, args, 120_000, opts.accountId)
  if ('error' in out) return { ok: false, dryRun, stdout: '', stderr: '', error: out.error }
  const ok = out.res.code === 0
  return {
    ok,
    dryRun,
    stdout: out.res.stdout,
    stderr: out.res.stderrTail,
    ...(!ok ? { error: out.res.stderrTail.trim() || `agy conversations compact exited with code ${String(out.res.code)}` } : {}),
  }
}
