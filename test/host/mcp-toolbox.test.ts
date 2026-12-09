import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  DEFAULT_MCP_TOKEN_BUDGET,
  estimateMcpToolsTokens,
  fitMcpEagerTools,
  isCoreMcpTool,
} from '../../src/host/mcp-toolbox.ts'

const tool = (name: string, descriptionBytes: number) => ({
  name,
  description: 'x'.repeat(descriptionBytes),
  inputSchema: { type: 'object' as const, properties: {} },
})

describe('MCP eager toolbox budget', () => {
  test('essential tools are selected first when the core schemas cannot all fit', () => {
    const tools = [tool('web_search', 130), tool('read', 130), tool('bash', 130)]
    const budget = estimateMcpToolsTokens(tools.slice(1))
    const eager = fitMcpEagerTools(tools, budget)
    assert.deepEqual(eager.map(t => t.name), ['read', 'bash'])
    assert.ok(estimateMcpToolsTokens(eager) <= budget)
  })

  test('an oversized essential tool leaves space for smaller tools', () => {
    const tools = [tool('run_code', 60_000), tool('read', 200)]
    assert.deepEqual(fitMcpEagerTools(tools, 1_000).map(t => t.name), ['read'])
    assert.deepEqual(fitMcpEagerTools(tools, 20), [])
  })

  test('the estimator matches agy: ceil(utf8Bytes / 3) over compact JSON', () => {
    const tools = [tool('read', 30)]
    const compact = Math.ceil(Buffer.byteLength(JSON.stringify(tools), 'utf8') / 3)
    assert.equal(estimateMcpToolsTokens(tools, 'compact'), compact)
    assert.ok(estimateMcpToolsTokens(tools, 'indent2') >= compact)
  })

  test('core classification uses the original name for host tools', () => {
    assert.equal(isCoreMcpTool(tool('read', 1)), true)
    assert.equal(isCoreMcpTool(tool('team_task_create', 1)), true)
    assert.equal(isCoreMcpTool(tool('custom_tool', 1)), false)
    assert.equal(isCoreMcpTool(tool('mcp_bash', 1)), false)
    assert.equal(isCoreMcpTool({ ...tool('mcp_bash', 1), dshName: 'bash' }), true)
  })

  test('the default budget stays below the agy 20k hard ceiling', () => {
    assert.ok(DEFAULT_MCP_TOKEN_BUDGET < 20_000)
  })
})
