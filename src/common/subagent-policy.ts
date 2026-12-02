// Policy helpers for restricting agy's built-in subagent tools when DSH
// owns orchestration (`nativeSubagents: false`, issue #258).

/** Built-in agy subagent / browser-subagent tools blocked when `nativeSubagents` is disabled. */
export const RESTRICTED_NATIVE_SUBAGENT_TOOLS = new Set([
  'invoke_subagent',
  'define_subagent',
  'manage_subagents',
  'browser_subagent',
])

/**
 * True when an unprefixed tool call targets one of agy's native subagent tools.
 * MCP-prefixed tools (e.g. DSH's own bridged subagent tools under `mcp_*`) are never restricted.
 */
export function isRestrictedNativeSubagentTool(name: string): boolean {
  const normalized = name.trim().toLowerCase()
  if (normalized === '' || normalized.startsWith('mcp_') || normalized.startsWith('mcp__')) return false
  return RESTRICTED_NATIVE_SUBAGENT_TOOLS.has(normalized)
}

/** Prompt directive injected for foreground turns when `nativeSubagents` is disabled. */
export const NATIVE_SUBAGENTS_DISABLED_NOTICE =
  'Native AGY subagent tools (`invoke_subagent`, `define_subagent`, `manage_subagents`, `browser_subagent`) are DISABLED for this session. Do NOT invoke them. Handle sub-tasks directly in this turn or use the bridged DSH MCP tools when exposed.'

/** Human-visible notice recorded once if agy attempts a restricted native subagent tool anyway. */
export function formatRestrictedSubagentWarning(toolName: string): string {
  return `Native AGY subagent tools are disabled in DSH settings (nativeSubagents=false). Blocked/flagged \`${toolName}\`; use DSH tools or execute directly in this turn.`
}
