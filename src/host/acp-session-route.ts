import { createHmac, randomBytes } from 'node:crypto'
import { acpMcpServer, mcpServerKey, type McpBridge } from './mcp-bridge.ts'
import type { BridgeStep } from './bridge-steps.ts'

// The bridge bearer token is visible to stdio clients. Keep a separate derivation
// key inside the host so a sibling that knows a session name cannot derive its route.
const secrets = new WeakMap<McpBridge, Buffer>()

export function acpSessionServer(bridge: McpBridge, sessionKey: string, step?: BridgeStep) {
  if (!step || step.signal.aborted || (sessionKey && step.agent.session.id !== sessionKey)) return
  let secret = secrets.get(bridge)
  if (!secret) {
    secret = randomBytes(32)
    secrets.set(bridge, secret)
  }
  // Anonymous calls must never share a catch-all alias or cache namespace.
  const owner = sessionKey || randomBytes(32).toString('hex')
  const route = 'acp:' + createHmac('sha256', secret).update(owner).digest('hex')
  const server = acpMcpServer(bridge, route, mcpServerKey(bridge.port, owner))
  // Only the host can wait on a specific grant. A stdio retry could borrow the next turn.
  server.env.push({ name: 'DSH_MCP_SESSION', value: sessionKey }, { name: 'DSH_MCP_STEP_WAIT_MS', value: '0' })
  return server
}
