import type { PluginConfig } from './types/config.ts'

type Scope = PluginConfig['mcpBridgeScope']
type Tool = { name: string }

// Exact names only. A plugin's read_ticket or terminal_report remains a host tool.
const BASIC_TOOLS = new Set([
  'read', 'read_image', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'ls',
  'bash', 'win_bash', 'pwsh', 'sh', 'shell', 'job_list', 'job_output', 'job_kill',
  'terminal_open', 'terminal_close', 'terminal_list', 'terminal_read', 'terminal_send', 'terminal_signal',
  'read_file', 'view_file', 'open_file', 'write_file', 'write_to_file', 'create_file', 'delete_file',
  'edit_file', 'replace_file_content', 'multi_replace_file_content', 'list_dir', 'list_directory',
  'grep_search', 'find_by_name', 'search_files', 'search_file_content', 'run_command', 'execute_command',
])

export const INTERNAL_TOOL_NAMES: ReadonlySet<string> = new Set(['agy_ask', 'agy_tool', 'agy_image'])

export function bridgeAllows(scope: Scope, allowlist: string, nativeWeb = false): (name: string) => boolean {
  const allowed = new Set(allowlist.split(',').map(s => s.trim()).filter(Boolean))
  return name => !(nativeWeb && (name === 'web_search' || name === 'web_fetch')) &&
    !INTERNAL_TOOL_NAMES.has(name) && (scope === 'all' || !BASIC_TOOLS.has(name)) &&
    (allowed.size === 0 || allowed.has(name))
}

// Apply the request's original ceiling plus live restrictions at every dispatch.
export function requestPolicy(opts: {
  scope?: () => Scope
  allowlist: () => string
  nativeWeb?: () => boolean
}): (name: string) => boolean {
  let scope = opts.scope?.() ?? 'all'
  let allowlist = opts.allowlist()
  let nativeWeb = opts.nativeWeb?.()
  const initial = bridgeAllows(scope, allowlist, nativeWeb)
  let current = initial
  return name => {
    const nextScope = opts.scope?.() ?? 'all'
    const nextList = opts.allowlist()
    const nextWeb = opts.nativeWeb?.()
    if (scope !== nextScope || allowlist !== nextList || nativeWeb !== nextWeb) {
      nativeWeb = nextWeb
      scope = nextScope
      allowlist = nextList
      current = bridgeAllows(scope, allowlist, nativeWeb)
    }
    return initial(name) && current(name)
  }
}

/** MCP tool names are [a-zA-Z0-9_-]; distinct DSH names may normalize to the same label. */
export function toMcpName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_')
}

/** `agy` rejects (and silently drops) MCP tool names outside `^[a-zA-Z0-9_-]{1,64}$`. */
export const MCP_TOOL_NAME_MAX = 64

/** Budget for the tool label `agy` builds as `mcp_<serverKey>_<label>`. */
export function toolNameBudget(serverKey: string): number {
  return MCP_TOOL_NAME_MAX - ('mcp_' + serverKey + '_').length
}

/** Deterministic FNV-1a hex, so a compressed label is identical on every `/tools` call. */
function shortHash(value: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/**
 * Fit a projected tool name into `maxLength`. Drops the redundant inner `mcp__`
 * wrapper first (the host tool is already namespaced by its own server), then
 * truncates and appends a stable hash so a long tool keeps one identity instead
 * of being dropped by `agy` (issue #299).
 */
export function compressMcpName(name: string, maxLength: number = Number.POSITIVE_INFINITY): string {
  if (name.length <= maxLength) return name
  const stripped = name.startsWith('mcp__') ? name.slice(5) : name
  if (stripped.length <= maxLength) return stripped
  const budget = Math.max(8, maxLength)
  const head = stripped.slice(0, budget - 7).replace(/[_-]+$/, '')
  return head + '_' + shortHash(stripped).slice(0, 6)
}

export function projectBridgeTools<T extends Tool>(
  schemas: readonly T[],
  allows: (name: string) => boolean,
  maxNameLength?: number,
) {
  const used = new Set<string>()
  return schemas.filter(tool => allows(tool.name)).map(tool => {
    const canonical = toMcpName(tool.name)
    let name = compressMcpName(canonical, maxNameLength)
    for (let i = 2; used.has(name); i++) name = compressMcpName(canonical + '__' + i, maxNameLength)
    used.add(name)
    return { tool, name }
  })
}

type BridgePolicy = Pick<PluginConfig, 'mcpBridgeScope' | 'mcpToolAllowlist'> &
  Partial<Pick<PluginConfig, 'mcpBridge' | 'mcpConfigScope' | 'mcpNativeWeb'>>

/** Input schemas are already step-scoped (including PTC expansion). Never union
 * a lease with the original request: even an empty lease is authoritative. */
export function projectStepTools<T extends Tool>(
  policy: BridgePolicy, server: string | undefined, schemas: readonly T[],
  request?: { transport: PluginConfig['transport']; lease?: readonly T[]; aux?: boolean },
) {
  if (!server || policy.mcpBridge === false || request?.aux ||
    (policy.mcpConfigScope === 'acp' && request?.transport === 'cli')) return []
  const allows = bridgeAllows(policy.mcpBridgeScope, policy.mcpToolAllowlist, policy.mcpNativeWeb)
  return projectBridgeTools(request?.lease ?? schemas, allows, toolNameBudget(server))
}

export interface BridgeDiagnostic {
  hostTools: string[]
  disabledSettings: ('mcpBridge' | 'forwardSystemPrompt')[]
  /**
   * The subagent relay is fully configured, but the session approval preset
   * may still auto-deny it: DSH's Full access preset pairs an unrestricted
   * sandbox with `approval: never`, so approval-requiring bridged tools
   * (e.g. `subagent`) are declined without a prompt. The plugin cannot read
   * the session preset, so this flags the trap instead of claiming health.
   */
  approvalPresetHint?: boolean
}

const DSH_SUBAGENT_TOOLS = new Set(['subagent', 'send_message', 'wait_agent', 'list_agents', 'list_subagent_models'])

export function diagnoseBridge(cfg: PluginConfig, tools: readonly Tool[] | undefined,
  logOnce: (key: string, message: string, level: 'info' | 'warn') => void): BridgeDiagnostic | null {
  if (!tools?.length) return null
  const hostTools = [...new Set(tools.map(t => t.name).filter(n => !BASIC_TOOLS.has(n) && !INTERNAL_TOOL_NAMES.has(n)))].sort()
  if (!hostTools.length) return null
  const disabledSettings = (['mcpBridge', 'forwardSystemPrompt'] as const).filter(key => !cfg[key])
  const approvalPresetHint = cfg.mcpBridge && cfg.mcpUseHostToolPolicy
    && cfg.mcpConfigScope === 'acp' && cfg.mcpBridgeScope === 'host-only'
    && hostTools.some(name => DSH_SUBAGENT_TOOLS.has(name))
  if (!disabledSettings.length && !approvalPresetHint) return null
  const diagnostic: BridgeDiagnostic = {
    hostTools,
    disabledSettings,
    ...(approvalPresetHint ? { approvalPresetHint: true } : {}),
  }
  const issues = []
  if (!cfg.mcpBridge) issues.push('To call these tools (mcpBridge=false), enable Reverse MCP bridge in Settings → Runtime.')
  if (!cfg.forwardSystemPrompt) issues.push('To forward DSH instructions (forwardSystemPrompt=false), enable forwardSystemPrompt in the plugin configuration.')
  if (approvalPresetHint) {
    issues.push('DSH subagent tools are bridged, but the Full access preset (approval: never) auto-denies approval-requiring bridged calls without a prompt, and Auto review (auto) rejects synthetic bridge call IDs with "pending root call is missing or ambiguous in the session log"; select Workspace Write (/permission workspace-write) to use them.')
  }
  const level = !cfg.mcpBridge && !cfg.forwardSystemPrompt ? 'info' : 'warn'
  logOnce('bridge:' + JSON.stringify(diagnostic), 'DSH host tools [' + hostTools.join(', ') + ']: ' + issues.join(' '), level)
  return diagnostic
}
