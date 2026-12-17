import { createHmac, randomBytes } from 'node:crypto'
import { acpMcpServer, mcpServerKey, type McpBridge } from './mcp-bridge.ts'
import type { BridgeStep, TurnOwner } from './bridge-steps.ts'

// The bridge bearer token is visible to stdio clients. Keep a separate derivation
// key inside the host so a sibling that knows a session name cannot derive its route.
const secrets = new WeakMap<McpBridge, Buffer>()

// Only the host can issue these receipts. Do not carry the old tool set across a wait.
const turns = new WeakMap<object, { bridge: McpBridge; owner: TurnOwner; route: string }>()
export function sealAcpTurn(bridge: McpBridge, route: string, owner: TurnOwner): object {
  const receipt = Object.freeze({})
  turns.set(receipt, { bridge, owner, route })
  return receipt
}

export function acpTurnOwner(bridge: McpBridge, route: string, receipt?: object) {
  const ticket = receipt && turns.get(receipt)
  if (ticket?.bridge === bridge && ticket.route === route && ticket.owner.valid?.()) return ticket.owner
  return undefined
}

export function bindAcpTurn(bridge: McpBridge, owner: TurnOwner, route: string, live: () => boolean) {
  return (alias: string, token: string) => {
    if (!live() || !owner.valid?.() || token !== route) throw new Error('Expired ACP bridge lease')
    return bridge.bindProcessRoute(alias, token, owner)
  }
}

export function acpSessionServer(bridge: McpBridge, sessionKey: string, step?: BridgeStep | TurnOwner) {
  if (!step || ('signal' in step ? step.signal.aborted : step.turnSignal?.aborted || !step.valid?.()) || (sessionKey && step.agent.session.id !== sessionKey)) return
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
