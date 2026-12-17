import { projectStepTools } from '../common/bridge-tools.ts'
import type { PluginConfig } from '../common/types/config.ts'
import { resolveStepSchemas, type PtcToolsServiceView } from './mcp-ptc.ts'
import type { BridgeStep } from './bridge-steps.ts'

const DSH_SUBAGENT_TOOLS = new Set(['subagent', 'send_message', 'wait_agent', 'list_agents', 'list_subagent_models'])

/** Identify relays whose execution authorization belongs to the live DSH step. */
export function ownsNativeSubagentApproval(
  cfg: PluginConfig, step: BridgeStep | undefined, sessionId: string, server: string, agyName: string, svc?: PtcToolsServiceView,
): boolean {
  if (!cfg.mcpUseHostToolPolicy || !cfg.mcpBridge || cfg.mcpConfigScope !== 'acp' || cfg.mcpBridgeScope !== 'host-only') return false
  if (!step || step.signal.aborted || String(step.agent.session.id) !== sessionId) return false
  const exposed = projectStepTools(cfg, server, resolveStepSchemas(step, svc))
  const tool = exposed.find(({ name }) => agyName === `mcp_${server}_${name}`)?.tool
  if (!tool || !DSH_SUBAGENT_TOOLS.has(tool.name)) return false
  return step.toolSet.view(step.agent).has(tool.name)
}
