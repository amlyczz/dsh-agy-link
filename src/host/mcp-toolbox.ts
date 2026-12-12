/**
 * [INPUT]: Sanitized reverse MCP tool definitions and the AGY token budget.
 * [OUTPUT]: Bounded AGY capability detection, tool classification, and catalogs.
 * [POS]: Preload policy for the reverse bridge. See .spec/security-hardening.md.
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import { semverAtLeast } from '../domain/quota/identity.ts'

export const MIN_LAZY_MCP_AGY_VERSION = '1.5.26'
export const LAZY_MCP_PROBE_TIMEOUT_MS = 2_000

export function supportsLazyMcpTools(version: string | null | undefined): boolean {
  return semverAtLeast(version, MIN_LAZY_MCP_AGY_VERSION)
}

export function createLazyMcpCapability(opts: {
  version: () => string | null | undefined
  resolveVersion: () => Promise<string | null | undefined> | string | null | undefined
  timeoutMs?: number
}): () => boolean | Promise<boolean> {
  let probe: Promise<boolean> | undefined
  return () => {
    const known = opts.version()
    if (known) return supportsLazyMcpTools(known)
    if (probe) return probe

    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<null>(resolve => {
      timer = setTimeout(() => resolve(null), opts.timeoutMs ?? LAZY_MCP_PROBE_TIMEOUT_MS)
      timer.unref?.()
    })
    probe = Promise.race([Promise.resolve().then(() => opts.resolveVersion()).catch(() => null), timeout])
      .then(probed => supportsLazyMcpTools(probed ?? opts.version()))
      .finally(() => clearTimeout(timer))
    return probe
  }
}

export interface ToolLike {
  name: string
  dshName?: string
  description: string
  inputSchema: Record<string, unknown>
  _meta?: Record<string, unknown>
}

export type McpTokenMetric = 'compact' | 'indent2' | 'blend'

/** Safely under `agy`'s 20,000-token legacy total-toolbox ceiling (< 1.5.26). */
export const DEFAULT_MCP_TOKEN_BUDGET = 18_000

/**
 * Safe eager-preload budget for AGY 1.5.26+ (`antigravity/alwaysLoad: true`).
 * AGY withholds eager tools once its own eager cap (~5.6 KB observed on 1.5.28)
 * is exceeded without demoting them to `Lazy:`, so staying <= 1,500 tokens
 * (~4.5 KB) keeps eager tools visible and lets overflow tools fall back cleanly.
 */
export const DEFAULT_EAGER_MCP_TOKEN_BUDGET = 1_500

/** Hard fallback for larger token budgets, below AGY 1.5.28's observed 5,580-byte limit. */
export const MAX_EAGER_MCP_UTF8_BYTES = 5_400

/** Resolve the token-estimator metric from `DSH_AGY_MCP_TOKEN_METRIC`. */
function getMcpTokenMetric(): McpTokenMetric {
  const raw = String(process.env.DSH_AGY_MCP_TOKEN_METRIC ?? 'compact').trim().toLowerCase()
  return raw === 'indent2' || raw === 'blend' ? raw : 'compact'
}

/** Match agy's internal token-budget estimator: `ceil(utf8Bytes / 3)`. */
export function estimateMcpToolsTokens(
  tools: readonly ToolLike[],
  metric: McpTokenMetric = getMcpTokenMetric(),
): number {
  const compact = Math.ceil(Buffer.byteLength(JSON.stringify(tools), 'utf8') / 3)
  if (metric === 'compact') return compact
  const indent2 = Math.ceil(Buffer.byteLength(JSON.stringify(tools, null, 2), 'utf8') / 3)
  return metric === 'indent2' ? indent2 : Math.max(compact, indent2)
}

function toolKey(tool: ToolLike): string {
  return typeof tool.dshName === 'string' && tool.dshName !== '' ? tool.dshName : tool.name
}

const CORE_MCP_TOOL_NAMES = new Set([
  // The PTC entry point: with a collapsed schema this is the ONLY tool agy sees,
  // so dropping it would leave the bridge with no way to call anything.
  'run_code',
  'list_agents',
  'wait_agent',
  'send_message',
  'interrupt_agent',
  'ask_user_question',
  'working_directory',
  'present',
  'todo_write',
  'read',
  'write',
  'edit',
  'glob',
  'grep',
  'bash',
  'pwsh',
  'read_image',
  'skill',
  'get_goal',
  'create_goal',
  'update_goal',
  'web_search',
  'web_fetch',
  'tool_search',
  'defer_execute_tool',
  'workflow_lite',
  'workflow',
  'mnemon_recall',
  'mnemon_remember',
  'mnemon_document_search',
  'mnemon_runtime_memory',
  'mnemon_status',
  'mnemon_memory_bodies',
])
const CORE_MCP_TOOL_PREFIXES = ['sws_', 'team_task_', 'subagent', 'grill_', 'job_', 'terminal_', 'schedule_']

const ESSENTIAL_MCP_TOOL_NAMES = new Set([
  'run_code',
  'tool_search',
  'defer_execute_tool',
  'sws_team_dispatch',
  'sws_subagent',
  'sws_selfcheck',
  'sws_route_plan',
  'sws_route_explain',
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
  'subagent',
  'subagent_fork',
  'list_agents',
  'interrupt_agent',
  'send_message',
  'wait_agent',
  'read',
  'write',
  'edit',
  'bash',
  'pwsh',
  'grep',
  'glob',
  'working_directory',
  'job_list',
  'job_output',
  'job_kill',
  'ask_user_question',
  'todo_write',
  'present',
  'skill',
  'create_goal',
  'get_goal',
  'update_goal',
  'web_fetch',
  'mnemon_recall',
  'mnemon_remember',
  'mnemon_document_search',
  'mnemon_runtime_memory',
  'mnemon_status',
  'mnemon_memory_bodies',
])

export function isCoreMcpTool(tool: ToolLike): boolean {
  const key = toolKey(tool)
  return CORE_MCP_TOOL_NAMES.has(key) || CORE_MCP_TOOL_PREFIXES.some(p => key.startsWith(p))
}

export function isEssentialMcpTool(tool: ToolLike): boolean {
  const name = toolKey(tool)
  return ESSENTIAL_MCP_TOOL_NAMES.has(name) || name.startsWith('team_task_')
}

const MODE_ENTRY_MCP_TOOL_NAMES = new Set(['run_code', 'tool_search', 'defer_execute_tool'])

const DEFAULT_EAGER_MCP_TOOL_NAMES = new Set([
  ...MODE_ENTRY_MCP_TOOL_NAMES,
  'read',
  'grep',
  'send_message',
])

export function isDefaultEagerMcpTool(tool: ToolLike): boolean {
  return DEFAULT_EAGER_MCP_TOOL_NAMES.has(toolKey(tool))
}

function eagerPriority(tool: ToolLike, pinned: ReadonlySet<string>): number {
  const key = toolKey(tool)
  if (MODE_ENTRY_MCP_TOOL_NAMES.has(key)) return 3
  if (pinned.has(key)) return 2
  return isEssentialMcpTool(tool) ? 1 : 0
}

/** Track exactly the serialized array size without re-encoding prior tools. */
export function createMcpToolBudget(
  maxTokens: number,
  selected: readonly ToolLike[] = [],
  maxUtf8Bytes = Infinity,
): (tool: ToolLike) => boolean {
  // With these JSON values, indentation only adds bytes, so blend also uses indent2.
  const indent = getMcpTokenMetric() === 'compact' ? undefined : 2
  let bytes = Buffer.byteLength(JSON.stringify(selected, null, indent))
  return tool => {
    // A single-tool array includes two brackets. For indent2 the comma
    // replaces a newline between elements; compact arrays need an extra byte.
    const next = bytes + Buffer.byteLength(JSON.stringify([tool], null, indent)) - 2
      + (indent === undefined && bytes > 2 ? 1 : 0)
    if (next > maxUtf8Bytes || Math.ceil(next / 3) > maxTokens) return false
    bytes = next
    return true
  }
}

/** Select complete eager declarations within budget, mode entries and essentials first. */
export function fitMcpEagerTools<T extends ToolLike>(tools: readonly T[], maxTokens: number, pinned: ReadonlySet<string> = new Set()): T[] {
  const prioritized = [...tools].sort((a, b) => eagerPriority(b, pinned) - eagerPriority(a, pinned))
  return prioritized.filter(createMcpToolBudget(maxTokens, [], MAX_EAGER_MCP_UTF8_BYTES))
}

export function logMcpDiagnostic(log: ((message: string) => void) | undefined, message: string): void {
  try { log?.(message) } catch { /* logging must never break a turn */ }
}

export function parseMcpEagerTools(value: string | undefined): ReadonlySet<string> {
  return new Set((value ?? '').split(',').map(name => name.trim()).filter(Boolean))
}

export function formatMcpToolNames(names: readonly string[], limit = 40): string {
  return names.slice(0, limit).join(', ') + (names.length > limit ? `, … (+${names.length - limit})` : '')
}

/**
 * Overflow guard called after upstream schema trimming stages still leave the
 * toolbox above `maxTokens`: prune largest non-core tools first, then degrade
 * to essential tools, or fail closed with `AGY_MCP_BUDGET_EXCEEDED`.
 */
export function fitMcpToolboxOverflow<T extends ToolLike>(
  tools: readonly T[],
  maxTokens = DEFAULT_MCP_TOKEN_BUDGET,
  log?: (message: string) => void,
  pinned: ReadonlySet<string> = new Set(),
): T[] {
  const metric = getMcpTokenMetric()
  const tokens = (list: readonly T[]): number => estimateMcpToolsTokens(list, metric)
  if (tokens(tools) <= maxTokens) return [...tools]

  const beforeTokens = tokens(tools)
  const beforeCount = tools.length
  const pruned: string[] = []
  const nonCore = tools
    .map((t, idx) => ({
      idx,
      name: toolKey(t),
      keep: pinned.has(toolKey(t)) || isCoreMcpTool(t) || isEssentialMcpTool(t),
      bytes: Buffer.byteLength(JSON.stringify(t), 'utf8'),
    }))
    .filter(e => !e.keep)
    .sort((a, b) => b.bytes - a.bytes)

  const dropped = new Set<number>()
  let current: T[] = [...tools]
  for (const entry of nonCore) {
    if (tokens(current) <= maxTokens) break
    dropped.add(entry.idx)
    pruned.push(entry.name)
    current = tools.filter((_, i) => !dropped.has(i))
  }

  let stage: 'enforced' | 'degraded' = 'enforced'
  if (tokens(current) > maxTokens) {
    current = tools.filter(t => pinned.has(toolKey(t)) || isEssentialMcpTool(t) || CORE_MCP_TOOL_PREFIXES.some(p => toolKey(t).startsWith(p)))
    stage = 'degraded'
    if (tokens(current) > maxTokens) {
      // Keep the mode's entry points together. A lone Deferred entry cannot
      // both discover and run tools, and PTC cannot run at all without run_code.
      const entries = current.filter(tool => eagerPriority(tool, pinned) === 3)
      if (entries.length > 0 && tokens(entries) <= maxTokens) {
        const fits = createMcpToolBudget(maxTokens, entries)
        const remaining = current.filter(tool => eagerPriority(tool, pinned) !== 3)
          .sort((a, b) => eagerPriority(b, pinned) - eagerPriority(a, pinned))
        const kept = new Set([...entries, ...remaining.filter(fits)])
        current = current.filter(tool => kept.has(tool))
      }
    }
  }

  const finalTokens = tokens(current)
  if (finalTokens > maxTokens) {
    logMcpDiagnostic(log, `[mcp] [error] budget guard exceeded <= ${maxTokens} tokens (metric=${metric}): ${finalTokens} tokens (tools=${current.length}, stage=${stage}, pruned=${pruned.length})`)
    throw Object.assign(new Error('AGY_MCP_BUDGET_EXCEEDED'), {
      code: 'AGY_MCP_BUDGET_EXCEEDED',
      tokens: finalTokens,
      limit: maxTokens,
      tools: current.length,
      metric,
    })
  }

  if (stage === 'enforced') {
    logMcpDiagnostic(log, `[mcp] budget guard enforced <= ${maxTokens} tokens (metric=${metric}): ${beforeCount} -> ${current.length} tools (${beforeTokens} -> ${finalTokens} tokens, pruned ${pruned.length} non-core: ${pruned.slice(0, 8).join(', ')}${pruned.length > 8 ? ', …' : ''})`)
  } else {
    logMcpDiagnostic(log, `[mcp] budget guard degraded to essential ${current.length} tools / ${finalTokens} tokens; pruned: ${formatMcpToolNames(pruned)}`)
  }
  return current
}
