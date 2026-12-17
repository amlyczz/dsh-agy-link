import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AcpProcess } from '../../../src/features/acp/client.ts'
import { bindAcpPermissionBridge } from '../../../src/features/acp/turn-format.ts'
import { ownsNativeSubagentApproval } from '../../../src/host/acp-mcp-approval.ts'
import { defaultConfig } from '../../../src/common/types.ts'

const server = 'dsh-tools-41700'
const cfg = {
  ...defaultConfig(), mcpBridge: true, mcpConfigScope: 'acp', mcpBridgeScope: 'host-only',
  mcpUseHostToolPolicy: true, nativeSubagents: false,
  mcpToolAllowlist: 'list_agents,read',
} as const
const agent = { session: { id: 'session-a' } }
const controller = new AbortController()
const schema = (name: string) => ({ name, description: name, parameters: { type: 'object' } })
const step = {
  agent, signal: controller.signal, schemas: [schema('list_agents'), schema('list_subagent_models'), schema('read')],
  toolSet: { view: (scope?: unknown) => scope === agent ? new Map([['list_agents', {}], ['read', {}]]) : new Map() },
}

test('only the selected native tool on the current ACP bridge is eligible', () => {
  const matches = (name: string, session = 'session-a') => ownsNativeSubagentApproval(cfg, step, session, server, name)
  assert.equal(matches(`mcp_${server}_list_agents`), true)
  assert.equal(matches(`mcp_${server}_list_agents`, 'another-session'), false)
  assert.equal(matches('mcp_another-server_list_agents'), false)
  assert.equal(matches(`mcp_${server}_list_subagent_models`), false)
  assert.equal(matches(`mcp_${server}_read`), false)
  assert.equal(matches('list_agents'), false)
  assert.equal(ownsNativeSubagentApproval({ ...cfg, mcpUseHostToolPolicy: false }, step, 'session-a', server, `mcp_${server}_list_agents`), false)
  controller.abort()
  assert.equal(matches(`mcp_${server}_list_agents`), false)
})

test('send only the one-time ACP option and preserve the existing path for all other requests', async () => {
  let handler: Parameters<AcpProcess['setPermissionHandler']>[1] | undefined
  let reviewed: string[] = []
  const proc: Pick<AcpProcess, 'setPermissionHandler' | 'setPermissionDenier'> = {
    setPermissionHandler(_sid, fn) { handler = fn; return () => {} },
    setPermissionDenier: () => () => {},
  }
  const bridgeTool = `mcp_${server}_list_agents`
  bindAcpPermissionBridge(proc, 'sid', { permissionMode: 'auto', sessionKey: 'session-a', isAux: false, signal: undefined }, {
    hostOwnsMcpApproval: name => name === bridgeTool,
    requestApproval: async ({ toolName }) => { reviewed.push(toolName); return 'rejected' },
  })
  assert.ok(handler)
  const allow = { kind: 'allow_once', optionId: 'once' }
  const persist = { kind: 'allow_always', optionId: 'always' }
  const deny = { kind: 'reject_once', optionId: 'deny' }
  const ask = (toolCall: Record<string, unknown>, options = [persist, allow, deny]) =>
    handler!({ sessionId: 'sid', toolCall: { toolCallId: 'call-1', ...toolCall }, options })
  assert.deepEqual(await ask({ name: bridgeTool }), { outcome: 'selected', optionId: 'once' })
  assert.deepEqual(await ask({ name: bridgeTool }, [persist, deny]), { outcome: 'selected', optionId: 'deny' })
  assert.deepEqual(await ask({ name: 'read_file', title: bridgeTool }), { outcome: 'selected', optionId: 'deny' })
  assert.deepEqual(reviewed, [bridgeTool, 'read_file'])
})

test('folded approval uses the same disambiguated step projection and rejects replaced definitions', () => {
  const tools = [schema('list.agents'), schema('list_agents')]
  const scoped = { ...cfg, mcpToolAllowlist: '' }
  const live = { ...step, signal: new AbortController().signal, schemas: [schema('run_code')],
    toolSet: { view: () => new Map(tools.map(t => [t.name, t])) } }
  const owns = (name: string) => ownsNativeSubagentApproval(scoped, live, 'session-a', server,
    'mcp_' + server + '_' + name, { schemas: () => tools })
  assert.equal(owns('list_agents'), false)
  assert.equal(owns('list_agents__2'), true)
  assert.equal(ownsNativeSubagentApproval(scoped, { ...live, schemas: tools }, 'session-a', server,
    'mcp_' + server + '_list_agents', { getAll: () => [schema('list_agents')] }), false)
})
