import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  DEFAULT_EAGER_MCP_TOKEN_BUDGET,
  DEFAULT_MCP_TOKEN_BUDGET,
  LAZY_MCP_PROBE_TIMEOUT_MS,
  MIN_LAZY_MCP_AGY_VERSION,
  createLazyMcpCapability,
  createMcpToolBudget,
  estimateMcpToolsTokens,
  fitMcpEagerTools,
  fitMcpToolboxOverflow,
  isCoreMcpTool,
  isEssentialMcpTool,
  isDefaultEagerMcpTool,
  supportsLazyMcpTools,
} from '../../src/host/mcp-toolbox.ts'

const tool = (name: string, descriptionBytes: number) => ({
  name,
  description: 'x'.repeat(descriptionBytes),
  inputSchema: { type: 'object' as const, properties: {} },
})

describe('cold-start MCP capability', () => {
  test('known versions return immediately without probing', () => {
    assert.equal(LAZY_MCP_PROBE_TIMEOUT_MS, 2_000)
    for (const [version, expected] of [['1.5.25', false], ['1.5.26', true]] as const) {
      const capability = createLazyMcpCapability({ version: () => version, resolveVersion: () => assert.fail('unexpected probe') })
      assert.equal(capability(), expected)
    }
  })

  test('concurrent cold-start calls share one version probe', async () => {
    let calls = 0
    let finish!: (version: string) => void
    const pendingVersion = new Promise<string>(resolve => { finish = resolve })
    const capability = createLazyMcpCapability({ version: () => '', resolveVersion: () => { calls++; return pendingVersion } })
    const first = capability()
    assert.equal(capability(), first)
    await Promise.resolve()
    assert.equal(calls, 1)
    finish('1.5.27')
    assert.equal(await first, true)
    assert.equal(capability(), first)
  })

  for (const result of ['throw', 'reject', 'null'] as const) {
    test(`a ${result} probe resolves conservatively and later known versions take precedence`, async () => {
      let calls = 0
      let version: string | null = null
      const capability = createLazyMcpCapability({
        version: () => version,
        resolveVersion: () => {
          calls++
          if (result === 'throw') throw new Error('spawn failed')
          return result === 'reject' ? Promise.reject(new Error('probe failed')) : null
        },
      })
      const first = capability()
      assert.equal(await first, false)
      assert.equal(capability(), first)
      assert.equal(calls, 1)
      version = '1.5.26'
      assert.equal(capability(), true)
      assert.equal(calls, 1)
    })
  }

  test('a stalled probe returns at the deadline and the cached version can still become ready', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let calls = 0
    let version: string | undefined
    let complete!: (version: string) => void
    const pendingVersion = new Promise<string>(resolve => { complete = resolve })
    const capability = createLazyMcpCapability({
      version: () => version, timeoutMs: 25,
      resolveVersion: async () => { calls++; version = await pendingVersion; return version },
    })
    const first = capability()
    await Promise.resolve()
    assert.equal(calls, 1)
    t.mock.timers.tick(25)
    assert.equal(await first, false)
    assert.equal(capability(), first)
    complete('1.5.27')
    await pendingVersion
    assert.equal(capability(), true)
    assert.equal(calls, 1)
  })
})

describe('MCP eager toolbox budget', () => {
  test('only known AGY versions from 1.5.26 support lazy client MCP tools', () => {
    assert.equal(MIN_LAZY_MCP_AGY_VERSION, '1.5.26')
    for (const version of [null, undefined, 'unavailable', '1.5.25']) assert.equal(supportsLazyMcpTools(version), false)
    for (const version of ['1.5.26', '1.5.27', '1.10.0', '2.0.0']) assert.equal(supportsLazyMcpTools(version), true)
  })

  for (const metric of ['compact', 'indent2', 'blend'] as const) {
    test(`incremental ${metric} budget matches full UTF-8 serialization`, t => {
      const previous = process.env.DSH_AGY_MCP_TOKEN_METRIC
      t.after(() => {
        if (previous === undefined) delete process.env.DSH_AGY_MCP_TOKEN_METRIC
        else process.env.DSH_AGY_MCP_TOKEN_METRIC = previous
      })
      process.env.DSH_AGY_MCP_TOKEN_METRIC = metric
      const first = { ...tool('read', 1), description: '工具🙂' }
      const second = tool('write', 20)
      const limit = estimateMcpToolsTokens([first, second], metric)
      const fits = createMcpToolBudget(limit, [first])
      assert.equal(fits(tool('too_large', 1000)), false)
      assert.equal(fits(second), true)
      assert.equal(fits(tool('third', 1)), false)
      assert.deepEqual(fitMcpEagerTools([first, second], limit - 1), [first])
    })
  }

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
    for (const name of ['run_code', 'tool_search', 'defer_execute_tool', 'team_task_reassign']) {
      assert.equal(isEssentialMcpTool({ ...tool('projected_name', 1), dshName: name }), true)
    }
  })

  test('mode entry points are selected before generic essentials under tight eager budget', () => {
    const tools = [tool('web_search', 130), tool('read', 130), tool('run_code', 130)]
    const budget = estimateMcpToolsTokens([tools[2]!])
    const eager = fitMcpEagerTools(tools, budget)
    assert.deepEqual(eager.map(t => t.name), ['run_code'])
    assert.ok(estimateMcpToolsTokens(eager) <= budget)
  })

  test('default preload uses exact original DSH names across tool name projection', () => {
    for (const name of ['run_code', 'tool_search', 'defer_execute_tool', 'read', 'grep', 'send_message']) {
      assert.equal(isDefaultEagerMcpTool({ ...tool('projected', 1), dshName: name }), true)
    }
    for (const name of ['write', 'bash', 'edit', 'mcp__search__read', 'tool_search_plugin']) {
      assert.equal(isDefaultEagerMcpTool({ ...tool('read', 1), dshName: name }), false)
    }
  })

  test('legacy overflow removes the largest non-core tool before dropping to essentials', () => {
    const tools = [tool('tiny_plugin', 10), tool('largest_plugin', 800), tool('read', 20), tool('web_search', 400)]
    const withoutLargest = [tools[0]!, tools[2]!, tools[3]!]
    assert.deepEqual(fitMcpToolboxOverflow(tools, estimateMcpToolsTokens(withoutLargest)), withoutLargest)
    assert.deepEqual(fitMcpToolboxOverflow(tools, estimateMcpToolsTokens([tools[2]!])), [tools[2]])
    assert.throws(() => fitMcpToolboxOverflow(tools, 1), { code: 'AGY_MCP_BUDGET_EXCEEDED' })
  })

  test('legacy overflow protects explicitly pinned tools from size pruning', () => {
    const pinned = tool('mcp__work__pinned', 5_000)
    const small = tool('mcp__work__small', 10)
    const essential = tool('read', 20)
    const tools = [pinned, small, essential]
    const budget = estimateMcpToolsTokens([pinned, essential])
    const kept = fitMcpToolboxOverflow(tools, budget, undefined, new Set(['mcp__work__pinned']))
    assert.deepEqual(kept.map(t => t.name), ['mcp__work__pinned', 'read'])
  })

  test('legacy overflow preserves mode entry points when essentials cannot fit together', () => {
    const [read, search, execute, run, send, schedule] = [
      tool('read', 800), tool('tool_search', 20), tool('defer_execute_tool', 20),
      tool('run_code', 20), tool('send_message', 20), tool('schedule_x', 20),
    ]
    const deferred = [read, send, search, execute]
    assert.deepEqual(fitMcpToolboxOverflow(deferred, estimateMcpToolsTokens([search, execute])), [search, execute])
    assert.throws(() => fitMcpToolboxOverflow(deferred, estimateMcpToolsTokens([search])), { code: 'AGY_MCP_BUDGET_EXCEEDED' })
    const ptc = [schedule, read, send, run]
    assert.deepEqual(fitMcpToolboxOverflow(ptc, estimateMcpToolsTokens([send, run])), [send, run])
  })

  test('legacy and eager budgets stay orthogonal and below AGY ceilings', () => {
    assert.ok(DEFAULT_MCP_TOKEN_BUDGET < 20_000)
    assert.ok(DEFAULT_EAGER_MCP_TOKEN_BUDGET <= 1_500)
    assert.ok(DEFAULT_EAGER_MCP_TOKEN_BUDGET < DEFAULT_MCP_TOKEN_BUDGET)
  })
})
