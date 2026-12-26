// Issue #299: agy silently drops MCP tool names outside ^[a-zA-Z0-9_-]{1,64}$,
// which made every `mcp__dingtalk-workspace__*` tool invisible over the bridge.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bridgeAllows, compressMcpName, MCP_TOOL_NAME_MAX, projectBridgeTools } from '../../src/common/bridge-tools.ts'

const NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/
const scheme = (name: string) => ({ name, description: name, parameters: { type: 'object' } })

test('issue #299: a long host tool name is compressed under the 64-char ceiling and stays valid', () => {
  const long = 'mcp__dingtalk-workspace__dingtalk_list_pending_approvals'
  const compressed = compressMcpName(long.replace(/[^a-zA-Z0-9_-]/g, '_'), 43)
  assert.ok(compressed.length <= 43, compressed)
  assert.match(compressed, NAME_RE)
  assert.ok(compressed.startsWith('dingtalk-workspace__dingtalk'), 'the redundant mcp__ wrapper is dropped first')
  assert.equal(compressed, compressMcpName(long.replace(/[^a-zA-Z0-9_-]/g, '_'), 43), 'stable across calls')
})

test('issue #299: two long names that only differ past the truncation point stay distinct', () => {
  const a = compressMcpName('mcp__dingtalk-workspace__dingtalk_get_calendar_event', 43)
  const b = compressMcpName('mcp__dingtalk-workspace__dingtalk_get_calendar_events', 43)
  assert.notEqual(a, b)
  assert.ok(a.length <= 43 && b.length <= 43)
})

test('issue #299: projectBridgeTools keeps a long tool in the list and preserves its host name', () => {
  const tools = projectBridgeTools(
    [scheme('mcp__dingtalk-workspace__dingtalk_get_calendar_event'), scheme('read')],
    () => true,
    43,
  )
  assert.equal(tools.length, 2, 'the long tool must not be dropped')
  const long = tools.find(({ tool }) => tool.name.includes('dingtalk'))
  assert.ok(long)
  assert.ok(long.name.length <= 43)
  assert.match(long.name, NAME_RE)
  assert.equal(long.tool.name, 'mcp__dingtalk-workspace__dingtalk_get_calendar_event', 'the reverse mapping keeps the original')
})

test('issue #299: an unbudgeted projection keeps the historical behaviour', () => {
  const tools = projectBridgeTools([scheme('mcp__x__y')], () => true)
  assert.equal(tools[0]?.name, 'mcp__x__y')
})

test('issue #299: the real bridge prefix fits dingtalk names into agy labels', () => {
  const server = 'dsh-tools-61809'
  const budget = MCP_TOOL_NAME_MAX - ('mcp_' + server + '_').length
  const tools = projectBridgeTools(
    ['mcp__dingtalk-workspace__dingtalk_get_calendar_event', 'mcp__dingtalk-workspace__dingtalk_list_pending_approvals']
      .map(scheme),
    () => true,
    budget,
  )
  for (const { name } of tools) {
    assert.ok(`mcp_${server}_${name}`.length <= 64, `mcp_${server}_${name}`)
    assert.match(`mcp_${server}_${name}`, NAME_RE)
  }
  assert.equal(new Set(tools.map(({ name }) => name)).size, tools.length)
})

test('issue #442: host-only filters Windows win_bash as a basic terminal tool', () => {
  const allows = bridgeAllows('host-only', '')
  assert.equal(allows('win_bash'), false)
  assert.equal(allows('bash'), false)
  assert.equal(allows('send_message'), true)
  assert.equal(bridgeAllows('all', '')('win_bash'), true)
})
