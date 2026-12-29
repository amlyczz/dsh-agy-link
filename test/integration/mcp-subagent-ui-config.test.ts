import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { apply } from '../../src/index.ts'
import { resolveConfig } from '../../src/common/config.ts'
import { ownsNativeSubagentApproval } from '../../src/host/acp-mcp-approval.ts'
import { BridgeSteps, enterHostStep } from '../../src/host/bridge-steps.ts'
import { startMcpBridge } from '../../src/host/mcp-bridge.ts'
import { sandboxEnv } from '../helpers/sandbox-env.ts'

test('toggling mcpConfigScope=acp and mcpUseHostToolPolicy=true via /config takes effect end-to-end for DSH subagent relay', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-subagent-ui-cfg-'))
  const restoreEnv = sandboxEnv(dir)
  const ctx = new Context()
  const routes: Array<{ path: string; handler: (req: unknown, res: unknown) => void }> = []
  try {
    ctx.plugin({
      name: 'subagent-ui-config-host',
      apply(c: Context) {
        c.provide('llm', { registerAdapter() { return () => undefined } })
        c.provide('commands', { register() { return () => undefined } })
        c.provide('webServer', {
          register(route: { kind: string; path: string; handler: (req: unknown, res: unknown) => void }) {
            routes.push(route)
          },
        })
      },
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    const initialCfg = {
      enabled: true,
      agyBin: '/nonexistent/test-agy',
      mcpBridge: true,
      mcpBridgeScope: 'all' as const,
      mcpConfigScope: 'global' as const,
      mcpUseHostToolPolicy: false,
      bootProbeEnabled: false,
    }
    apply(ctx, initialCfg)
    await new Promise(resolve => setTimeout(resolve, 80))

    const configRoute = routes.find(r => r.path === '/plugins/agy-link/config')
    const statusRoute = routes.find(r => r.path === '/plugins/agy-link/status')
    assert.ok(configRoute, 'config route must be registered')
    assert.ok(statusRoute, 'status route must be registered')

    const postConfig = (body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> =>
      new Promise((resolve) => {
        let status = 0
        let raw = ''
        configRoute.handler(
          {
            method: 'POST',
            on(e: string, cb: (c: Buffer) => void) {
              if (e === 'data') cb(Buffer.from(JSON.stringify(body)))
              if (e === 'end') cb(Buffer.alloc(0))
            },
          },
          {
            writeHead(s: number) { status = s },
            end(chunk?: string | Buffer) {
              if (chunk) raw += String(chunk)
              resolve({ status, body: raw ? JSON.parse(raw) as Record<string, unknown> : {} })
            },
          },
        )
      })

    const getStatus = (): Promise<Record<string, unknown>> =>
      new Promise((resolve) => {
        let raw = ''
        statusRoute.handler(
          { method: 'GET', url: '/plugins/agy-link/status', headers: {} },
          {
            writeHead() {},
            end(chunk?: string | Buffer) {
              if (chunk) raw += String(chunk)
              resolve(JSON.parse(raw) as Record<string, unknown>)
            },
          },
        )
      })

    const beforeStatus = await getStatus()
    assert.equal(beforeStatus.mcpBridge, true)
    assert.equal(beforeStatus.mcpBridgeScope, 'all')
    assert.equal(beforeStatus.mcpConfigScope, 'global')
    assert.equal(beforeStatus.mcpUseHostToolPolicy, false)

    // Switch via the exact HTTP calls made by RuntimeControlsRows UI controls.
    assert.equal((await postConfig({ key: 'mcpBridgeScope', value: 'host-only' })).status, 200)
    assert.equal((await postConfig({ key: 'mcpConfigScope', value: 'acp' })).status, 200)
    assert.equal((await postConfig({ key: 'mcpUseHostToolPolicy', value: true })).status, 200)

    const afterStatus = await getStatus()
    assert.equal(afterStatus.mcpBridgeScope, 'host-only')
    assert.equal(afterStatus.mcpConfigScope, 'acp')
    assert.equal(afterStatus.mcpUseHostToolPolicy, true)

    const overridesPath = join(dir, 'agy-link', 'runtime-overrides.json')
    const overrides = JSON.parse(readFileSync(overridesPath, 'utf8')) as Record<string, unknown>
    assert.equal(overrides.mcpBridgeScope, 'host-only')
    assert.equal(overrides.mcpConfigScope, 'acp')
    assert.equal(overrides.mcpUseHostToolPolicy, true)

    // Switching mcpConfigScope from global -> acp must not leave a bridge entry in global mcp_config.json.
    const globalMcpPath = join(dir, '.gemini', 'config', 'mcp_config.json')
    if (existsSync(globalMcpPath)) {
      const parsed = JSON.parse(readFileSync(globalMcpPath, 'utf8')) as { mcpServers?: Record<string, unknown> }
      const bridgeEntries = Object.keys(parsed.mcpServers ?? {}).filter(k => k.startsWith('dsh-tools-'))
      assert.deepEqual(bridgeEntries, [], 'global mcp_config.json must be cleaned when switching to acp scope')
    }

    // Verify the persisted runtime overrides actually unlock the DSH native subagent relay.
    const effectiveBefore = resolveConfig(initialCfg, {}, {})
    const effectiveAfter = resolveConfig(initialCfg, {}, overrides)
    const schema = (name: string) => ({ name, description: name, parameters: { type: 'object' } })
    const dshSubagents = ['subagent', 'send_message', 'wait_agent', 'list_agents', 'list_subagent_models']
    const allStepTools = [...dshSubagents, 'read', 'bash'].map(schema)
    const agent = { id: 'sess-e2e', status: 'running', session: { id: 'sess-e2e' } }
    const toolStep = { agent, declarations: allStepTools }
    const ac = new AbortController()
    const steps = new BridgeSteps()
    steps.capture({ agent, signal: ac.signal, toolStep } as never)

    const mockCtx = {
      get: (key: string) => (key === 'agents' ? { get: (id: unknown) => (String(id) === agent.id ? agent : undefined) } : undefined),
    } as unknown as Context
    const serverKey = 'dsh-tools-48576-abcdef123456'
    const lease = enterHostStep(mockCtx, steps, { sessionId: agent.id, signal: ac.signal, tools: allStepTools }, serverKey)!
    const routeToken = lease.bind('acc-1')
    const liveStep = steps.resolve(routeToken)!

    // Before UI toggles: native subagent relay approval is denied.
    assert.equal(
      ownsNativeSubagentApproval(effectiveBefore, liveStep, agent.id, serverKey, `mcp_${serverKey}_subagent`),
      false,
    )
    // After UI toggles: native subagent relay approval is granted.
    assert.equal(
      ownsNativeSubagentApproval(effectiveAfter, liveStep, agent.id, serverKey, `mcp_${serverKey}_subagent`),
      true,
    )

    // Verify live HTTP bridge exposes all 5 DSH subagent tools (omitting basic read/bash) and executes subagent.
    let executedTool: string | undefined
    const bridge = await startMcpBridge({
      bridgeScript: '/nonexistent/bridge.mjs',
      scope: () => effectiveAfter.mcpBridgeScope,
      allowlist: () => effectiveAfter.mcpToolAllowlist,
      resolveStep: token => steps.resolve(token),
      tools: () => ({
        schemas: () => allStepTools,
        execute: async (input) => {
          executedTool = input.calls[0]?.name
          assert.equal((input as { toolStep?: unknown }).toolStep, toolStep)
          return { results: [{ callId: input.calls[0]!.id, result: { text: 'Hi! 73924' } }] }
        },
      }),
    })
    try {
      const headers = {
        authorization: 'Bearer ' + bridge.token,
        'x-dsh-route': routeToken,
        'x-dsh-server-key': `dsh-tools-${bridge.port}-abcdef123456`,
      }
      const listRes = await fetch(bridge.url + '/tools', { method: 'GET', headers })
      assert.equal(listRes.status, 200)
      const listBody = (await listRes.json()) as { tools: Array<{ dshName: string }> }
      assert.deepEqual(listBody.tools.map(t => t.dshName).sort(), [...dshSubagents].sort())

      const callRes = await fetch(bridge.url + '/call', {
        method: 'POST',
        headers,
        body: JSON.stringify({ dshName: 'subagent', arguments: { prompt: 'Say hi and repeat 73924' } }),
      })
      assert.equal(callRes.status, 200)
      const callBody = (await callRes.json()) as { text?: string }
      assert.equal(executedTool, 'subagent')
      assert.equal(callBody.text, 'Hi! 73924')
    } finally {
      lease.close()
      await bridge.close()
    }
  } finally {
    await ctx.fiber.dispose()
    restoreEnv()
    rmSync(dir, { recursive: true, force: true })
  }
})
