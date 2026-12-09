/**
 * [INPUT]: Sanitized reverse MCP tool definitions and the AGY token budget.
 * [OUTPUT]: Token estimates, core classification, and a bounded eager subset.
 * [POS]: Preload policy for the reverse bridge. See .spec/security-hardening.md.
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

export interface ToolLike {
  name: string
  dshName?: string
  description: string
  inputSchema: Record<string, unknown>
  _meta?: Record<string, unknown>
}

export type McpTokenMetric = 'compact' | 'indent2' | 'blend'

/** Safely under `agy`'s 20,000-token hard ceiling. */
export const DEFAULT_MCP_TOKEN_BUDGET = 18_000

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

function isEssentialMcpTool(tool: ToolLike): boolean {
  return ESSENTIAL_MCP_TOOL_NAMES.has(toolKey(tool))
}

/** Prefer essential tools when the compressed core set still exceeds the eager budget. */
export function fitMcpEagerTools<T extends ToolLike>(tools: readonly T[], maxTokens: number): T[] {
  const metric = getMcpTokenMetric()
  const prioritized = [...tools].sort((a, b) => Number(isEssentialMcpTool(b)) - Number(isEssentialMcpTool(a)))
  const eager: T[] = []
  for (const tool of prioritized) {
    if (estimateMcpToolsTokens([...eager, tool], metric) <= maxTokens) eager.push(tool)
  }
  return eager
}
