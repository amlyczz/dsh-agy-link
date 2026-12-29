// Full access (`approval: never`) auto-denies bridged DSH tools that need
// approval (e.g. `subagent`) even when the reverse MCP bridge and host tool
// policy are fully configured, with no hint why. The bridge diagnostic must
// surface that trap instead of reporting a healthy step.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { diagnoseBridge } from '../../src/common/bridge-tools.ts'
import { defaultConfig } from '../../src/common/types.ts'

const relayCfg = () => ({
  ...defaultConfig(),
  mcpBridge: true,
  forwardSystemPrompt: true,
  mcpUseHostToolPolicy: true,
  mcpConfigScope: 'acp' as const,
  mcpBridgeScope: 'host-only' as const,
})

test('relay-ready step with subagent tools reports the approval-preset trap', () => {
  const logs: string[] = []
  const diagnostic = diagnoseBridge(relayCfg(), [{ name: 'subagent' }, { name: 'wait_agent' }],
    (_key, msg, level) => logs.push(level + ': ' + msg))
  assert.ok(diagnostic, 'diagnostic must not be null for a relay-ready step')
  assert.equal(diagnostic.approvalPresetHint, true)
  assert.deepEqual(diagnostic.disabledSettings, [])
  assert.equal(logs.length, 1)
  assert.match(logs[0]!, /Full access/)
  assert.match(logs[0]!, /approval: never/)
  assert.match(logs[0]!, /Auto review/)
  assert.match(logs[0]!, /workspace-write/)
})

test('issue #462: auto-review missing root call error is annotated with workspace-write guidance', async () => {
  const { executeBridgeToolCall } = await import('../../src/host/mcp-bridge-dispatch.ts')
  const { ToolChangeHub } = await import('../../src/host/tool-change-hub.ts')
  const out = await executeBridgeToolCall({
    svc: {
      execute: async () => ({
        isError: true,
        content: [{
          type: 'text',
          text: 'Error: Auto review of tool "subagent" failed; its body was not executed: auto-review: the pending root call is missing or ambiguous in the session log',
        }],
      }),
    },
    dshName: 'subagent',
    args: { prompt: 'hi' },
    callId: 'agy-mcp-test-1',
    initialStep: undefined,
    agent: undefined,
    isPtc: false,
    allows: () => true,
    res: { on() {}, off() {}, removeListener() {} } as never,
    clientSignal: new AbortController().signal,
    toolChanges: new ToolChangeHub(),
    callRebindWaitMs: 0,
    audit: () => {},
  })
  assert.equal(out.status, 422)
  assert.equal(out.body.ok, false)
  assert.match(String(out.body.error), /Auto review preset/)
  assert.match(String(out.body.error), /\/permission workspace-write/)
})

test('no approval-preset hint without subagent tools or without host tool policy', () => {
  const logs: string[] = []
  const log = (_key: string, msg: string, level: string) => logs.push(level + ': ' + msg)
  assert.equal(diagnoseBridge(relayCfg(), [{ name: 'read_ticket' }], log), null)
  assert.equal(diagnoseBridge({ ...relayCfg(), mcpUseHostToolPolicy: false }, [{ name: 'subagent' }], log), null)
  assert.equal(logs.length, 0)
})
