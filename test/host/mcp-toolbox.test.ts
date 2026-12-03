// agy enforces a 20k toolbox ceiling by dropping the LARGEST tools, which are
// often the host's core ones. The guard runs after the upstream trimming stages
// and prunes non-core tools first, degrades to essential tools, then fails
// closed instead of letting agy silently drop something it needs.
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  DEFAULT_MCP_TOKEN_BUDGET,
  estimateMcpToolsTokens,
  fitMcpToolboxOverflow,
  isCoreMcpTool,
  isEssentialMcpTool,
} from '../../src/host/mcp-toolbox.ts'

const tool = (name: string, descriptionBytes: number) => ({
  name,
  description: 'x'.repeat(descriptionBytes),
  inputSchema: { type: 'object' as const, properties: {} },
})

describe('MCP toolbox overflow guard', () => {
  test('a toolbox within budget is returned unchanged, in order', () => {
    const tools = [tool('read', 40), tool('custom_tool', 40)]
    const out = fitMcpToolboxOverflow(tools, 10_000)
    assert.deepEqual(out.map(t => t.name), ['read', 'custom_tool'])
  })

  test('non-core tools are pruned largest-first until the toolbox fits', () => {
    const logs: string[] = []
    const tools = [
      tool('read', 200),
      tool('huge_noncore', 30_000),
      tool('small_noncore', 200),
    ]
    const out = fitMcpToolboxOverflow(tools, 6_000, m => logs.push(m))
    assert.deepEqual(out.map(t => t.name), ['read', 'small_noncore'])
    assert.match(logs.join('\n'), /pruned 1 non-core: huge_noncore/)
  })

  test('a core tool survives even when it is the largest', () => {
    // `run_code` is the PTC entry point: pruning non-core must never take it.
    const tools = [tool('run_code', 6_000), tool('huge_noncore', 40_000)]
    const out = fitMcpToolboxOverflow(tools, 6_000)
    assert.deepEqual(out.map(t => t.name), ['run_code'])
  })

  test('an oversized single core tool fails closed rather than shipping', () => {
    const tools = [tool('run_code', 40_000), tool('small_noncore', 200)]
    assert.throws(() => fitMcpToolboxOverflow(tools, 6_000), /AGY_MCP_BUDGET_EXCEEDED/)
  })

  test('only essential tools remain when pruning non-core is not enough', () => {
    const logs: string[] = []
    // `web_search` is core but not essential: pruning non-core cannot drop it,
    // so the guard has to degrade to the essential set to fit.
    const tools = [
      tool('web_search', 60_000),
      tool('read', 200),
      tool('custom_a', 60_000),
    ]
    const out = fitMcpToolboxOverflow(tools, 1_000, m => logs.push(m))
    assert.deepEqual(out.map(t => t.name), ['read'])
    assert.match(logs.join('\n'), /degraded to essential 1 tools/)
  })

  test('an unfittable essential set fails closed with AGY_MCP_BUDGET_EXCEEDED', () => {
    const tools = [tool('subagent', 60_000), tool('read', 60_000)]
    assert.throws(
      () => fitMcpToolboxOverflow(tools, 1_000),
      (err: NodeJS.ErrnoException & { tokens?: number; limit?: number }) => {
        assert.equal(err.message, 'AGY_MCP_BUDGET_EXCEEDED')
        assert.equal(err.code, 'AGY_MCP_BUDGET_EXCEEDED')
        assert.equal(err.limit, 1_000)
        assert.ok(typeof err.tokens === 'number' && err.tokens > 1_000)
        return true
      },
    )
  })

  test('a throwing logger never breaks the fit', () => {
    const tools = [tool('read', 200), tool('huge_noncore', 30_000)]
    assert.deepEqual(
      fitMcpToolboxOverflow(tools, 6_000, () => { throw new Error('logger down') }).map(t => t.name),
      ['read'],
    )
  })

  test('the estimator matches agy: ceil(utf8Bytes / 3) over compact JSON', () => {
    const tools = [tool('read', 30)]
    const compact = Math.ceil(Buffer.byteLength(JSON.stringify(tools), 'utf8') / 3)
    assert.equal(estimateMcpToolsTokens(tools, 'compact'), compact)
    assert.ok(estimateMcpToolsTokens(tools, 'indent2') >= compact)
  })

  test('core and essential classification covers host families', () => {
    assert.equal(isCoreMcpTool(tool('read', 1)), true)
    assert.equal(isCoreMcpTool(tool('team_task_create', 1)), true)
    assert.equal(isCoreMcpTool(tool('custom_tool', 1)), false)
    assert.equal(isEssentialMcpTool(tool('custom_tool', 1)), false)
    assert.equal(isEssentialMcpTool(tool('sws_subagent', 1)), true)
  })

  test('the default budget stays below the agy 20k hard ceiling', () => {
    assert.ok(DEFAULT_MCP_TOKEN_BUDGET < 20_000)
  })
})
