// End-to-end tests for delegating reverse-bridged DSH plugin tool cards
// (e.g. `dshm_search` / `dshm_list`) through `agy_tool` -> `tool.call.toolview`.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import {
  AgyMirrorToolView,
  buildDelegatedProps,
  findDelegatedToolView,
  installAgyToolView,
  isBridgeServer,
  mirrorCardModel,
  setToolViewSlotsForTest,
} from '../../src/client/toolview/index.ts'
import { RunRegistry } from '../../src/host/run-registry.ts'
import { startMcpBridge } from '../../src/host/mcp-bridge.ts'
import { defineAgyMirrorTool } from '../../src/provider/mirror/definition.ts'

const require = createRequire(import.meta.url)
const React = require('react') as {
  createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown
}
const { renderToStaticMarkup } = require('react-dom/server') as {
  renderToStaticMarkup: (element: unknown) => string
}

function withGlobalRequire<T>(fn: () => T): T {
  const g = globalThis as { require?: unknown }
  const prev = g.require
  g.require = require
  try {
    return fn()
  } finally {
    if (prev === undefined) delete g.require
    else g.require = prev
  }
}

function settledBlock(tool: string, input: Record<string, unknown>, meta?: unknown, extra?: Record<string, unknown>) {
  return {
    kind: 'tool-result',
    call: {
      name: 'agy_tool',
      argsRaw: JSON.stringify({ run: 'r1', step: 0, tool, input }),
    },
    content: [{ type: 'text', text: 'Plugin cards shown: 1/1' }],
    isError: false,
    ...(meta !== undefined ? { meta } : {}),
    ...extra,
  }
}

test('isBridgeServer recognizes both port-only and session-scoped bridge server keys', () => {
  assert.equal(isBridgeServer('dsh-tools'), true)
  assert.equal(isBridgeServer('dsh-tools-58140'), true)
  assert.equal(isBridgeServer('dsh-tools-58140-29ef8cad774b'), true)
  assert.equal(isBridgeServer('external-mcp'), false)
  assert.equal(isBridgeServer(undefined), false)
})

test('session-scoped bridge server key receives the DSH badge in mirrorCardModel', () => {
  const block = settledBlock('call_mcp_tool', {
    ServerName: 'dsh-tools-58140-29ef8cad774b',
    ToolName: 'dshm_search',
    Arguments: { query: '跨会话', limit: 20 },
  })
  const model = mirrorCardModel(block as never)
  assert.equal(model.kind, 'generic')
  assert.equal(model.tool, 'dshm_search')
  assert.equal(model.server, 'dsh-tools-58140-29ef8cad774b')
  assert.deepEqual(model.badges, [{ label: 'DSH', tone: 'accent' }])
})

test('AgyMirrorToolView delegates reverse-bridged dshm_search with unwrapped args and meta', () => {
  const received: Array<Record<string, unknown>> = []
  const FakeSearchToolView = (props: Record<string, unknown>) => {
    received.push(props)
    const meta = (props.block as { meta?: { items?: Array<{ id: string; name: string }> } })?.meta
    const items = meta?.items ?? []
    return React.createElement(
      'div',
      { 'data-testid': 'dshm-cards' },
      ...items.map((it) => React.createElement('span', { key: it.id }, it.name)),
    )
  }

  setToolViewSlotsForTest({
    entries: (name) =>
      name === 'tool.call.toolview'
        ? [
            { options: { key: 'dshm_search', priority: 5 }, component: () => React.createElement('div', null, 'shadowed') },
            { options: { key: 'dshm_search', priority: 0 }, component: FakeSearchToolView },
          ]
        : [],
  })

  try {
    const payload = {
      kind: 'dshm-search',
      query: '跨会话',
      items: [{ id: 'venshell--dsh-session-dm', name: 'dsh-session-dm' }],
    }
    const block = settledBlock(
      'call_mcp_tool',
      {
        ServerName: 'dsh-tools-58140-29ef8cad774b',
        ToolName: 'dshm_search',
        Arguments: { query: '跨会话', limit: 20 },
      },
      payload,
    )
    const html = withGlobalRequire(() =>
      renderToStaticMarkup(
        React.createElement(AgyMirrorToolView, {
          callId: 'call-1',
          toolName: 'agy_tool',
          block,
        }),
      ),
    )
    assert.ok(html.includes('data-testid="dshm-cards"'), `expected delegated cards in html: ${html}`)
    assert.ok(html.includes('dsh-session-dm'), `expected plugin name in html: ${html}`)
    assert.ok(!html.includes('shadowed'), 'lowest priority entry must win')
    assert.equal(received.length, 1)
    assert.equal(received[0]!.toolName, 'dshm_search')
    const unwrappedBlock = received[0]!.block as { call: { name: string; argsRaw: string }; meta: unknown }
    assert.equal(unwrappedBlock.call.name, 'dshm_search')
    assert.deepEqual(JSON.parse(unwrappedBlock.call.argsRaw), { query: '跨会话', limit: 20 })
    assert.deepEqual(unwrappedBlock.meta, payload)
    assert.deepEqual(received[0]!.meta, payload)
  } finally {
    setToolViewSlotsForTest(null)
  }
})

test('does not delegate non-bridge MCP servers, built-in specialized cards, running calls, errors, or self keys', () => {
  let called = 0
  const SpyView = () => {
    called += 1
    return React.createElement('div', null, 'spy')
  }
  setToolViewSlotsForTest({
    entries: () => [
      { options: { key: 'dshm_search', priority: 0 }, component: SpyView },
      { options: { key: 'bash', priority: 0 }, component: SpyView },
      { options: { key: 'agy_tool', priority: 0 }, component: SpyView },
      { options: { key: 'run_code', priority: 0 }, component: SpyView },
    ],
  })

  try {
    assert.equal(findDelegatedToolView('agy_tool'), null)
    assert.equal(findDelegatedToolView('run_code'), null)

    withGlobalRequire(() => {
      // External MCP server (not dsh-tools)
      renderToStaticMarkup(
        React.createElement(AgyMirrorToolView, {
          callId: 'c-ext',
          toolName: 'agy_tool',
          block: settledBlock('call_mcp_tool', { ServerName: 'github', ToolName: 'dshm_search', Arguments: {} }),
        }),
      )
      // Built-in specialized card (bash -> terminal)
      renderToStaticMarkup(
        React.createElement(AgyMirrorToolView, {
          callId: 'c-bash',
          toolName: 'agy_tool',
          block: settledBlock('mcp_dsh-tools-58140_bash', { command: 'ls' }),
        }),
      )
      // Error block
      renderToStaticMarkup(
        React.createElement(AgyMirrorToolView, {
          callId: 'c-err',
          toolName: 'agy_tool',
          block: settledBlock('mcp_dsh-tools-58140_dshm_search', { query: 'x' }, undefined, { isError: true }),
        }),
      )
      // Running (unsettled) block
      renderToStaticMarkup(
        React.createElement(AgyMirrorToolView, {
          callId: 'c-run',
          toolName: 'agy_tool',
          block: {
            name: 'agy_tool',
            argsRaw: JSON.stringify({ run: 'r1', step: 0, tool: 'mcp_dsh-tools-58140_dshm_search', input: { query: 'x' } }),
          },
        }),
      )
    })
    assert.equal(called, 0, 'none of the guarded cases should delegate')
  } finally {
    setToolViewSlotsForTest(null)
  }
})

test('installAgyToolView attaches and detaches the slots reader on dispose', () => {
  let dispose: (() => void) | undefined
  const Dummy = () => null
  installAgyToolView({
    slots: {
      inject: (_name, reg) => { dispose = reg() },
      register: () => () => {},
      entries: () => [{ options: { key: 'dshm_list', priority: 0 }, component: Dummy }],
    },
  })
  assert.equal(findDelegatedToolView('dshm_list'), Dummy)
  dispose?.()
  assert.equal(findDelegatedToolView('dshm_list'), null)
})

test('buildDelegatedProps unwraps running call blocks cleanly', () => {
  const props = buildDelegatedProps(
    {
      callId: 'c1',
      toolName: 'agy_tool',
      block: { name: 'agy_tool', argsRaw: '{}' },
    },
    { tool: 'dshm_search', input: { query: 'abc' } },
  )
  assert.equal(props.toolName, 'dshm_search')
  assert.equal((props.block as { name: string }).name, 'dshm_search')
  assert.deepEqual(JSON.parse((props.block as { argsRaw: string }).argsRaw), { query: 'abc' })
})

test('host round-trip: mcp-bridge forwards settled.meta to RunRecording and agy_tool presentationMeta', async () => {
  const searchMeta = {
    kind: 'dshm-search',
    query: '跨会话',
    items: [{ id: 'venshell--dsh-session-dm', name: 'dsh-session-dm' }],
  }
  const runs = new RunRegistry()
  const rec = runs.create()

  const bridge = await startMcpBridge({
    bridgeScript: '/tmp/bridge.mjs',
    allowlist: () => '',
    tools: () => ({
      getAll: () => [{ name: 'dshm_search', description: 'search', parameters: { type: 'object', properties: {} } }],
      execute: async (input) => ({
        results: [
          {
            callId: input.calls?.[0]?.id ?? input.callId,
            result: {
              content: [{ type: 'text', text: 'Plugin cards shown: 1/1' }],
              meta: searchMeta,
            },
          },
        ],
      }),
    }),
    onToolResultMeta: ({ sessionId, dshName, meta }) => {
      if (sessionId === 'session-test-1') rec.recordBridgedToolMeta(dshName, meta)
    },
  })

  try {
    const res = await fetch(`${bridge.url}/call`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bridge.token}`,
        'content-type': 'application/json',
        'x-dsh-session': 'session-test-1',
      },
      body: JSON.stringify({ dshName: 'dshm_search', arguments: { query: '跨会话' } }),
    })
    assert.equal(res.status, 200)
    const body = (await res.json()) as Record<string, unknown>
    assert.equal(body.ok, true)
    assert.equal(body.text, 'Plugin cards shown: 1/1')
    assert.equal('meta' in body, false, 'host-only presentationMeta must not bloat the MCP response sent to agy')

    // Record the completed tool step and replay via agy_tool mirror
    rec.append({
      kind: 'step',
      stepKey: 's1',
      stepKind: 'tool',
      text: '',
      tool: {
        name: 'call_mcp_tool',
        args: { ServerName: 'dsh-tools-1234', ToolName: 'dshm_search', Arguments: { query: '跨会话' } },
        output: 'Plugin cards shown: 1/1',
      },
    } as never)
    rec.append({
      kind: 'step',
      stepKey: 's2',
      stepKind: 'tool',
      text: '',
      tool: { name: 'run_command', args: { CommandLine: 'echo hi' }, output: 'hi' },
    } as never)

    const mirror = defineAgyMirrorTool({ runs })
    const sig = new AbortController().signal
    const out0 = await mirror.execute({ run: rec.runId, step: 0, tool: 'call_mcp_tool' } as never, { signal: sig } as never)
    assert.equal(out0, 'Plugin cards shown: 1/1')
    assert.deepEqual(
      mirror.output.presentationMeta?.({ run: rec.runId, step: 0 } as never, out0 as never),
      searchMeta,
    )

    // Non-bridged step returns null (lossless JsonValue, never undefined)
    const out1 = await mirror.execute({ run: rec.runId, step: 1, tool: 'run_command' } as never, { signal: sig } as never)
    assert.equal(out1, 'hi')
    assert.equal(
      mirror.output.presentationMeta?.({ run: rec.runId, step: 1 } as never, out1 as never),
      null,
    )
  } finally {
    await bridge.close()
  }
})
