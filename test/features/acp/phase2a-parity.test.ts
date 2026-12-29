// Regression coverage for Phase 2-A agy 1.5.20 x DSH parity:
// - ACP session/request_permission -> DSH ApprovalService bridge
// - addDirs config, /agy add-dir command, and ACP/CLI merge
// - standalone mcpSchemaDoctor wrap & restore when mcpBridge is off
// - /aplan provider guard (never leaks forcedPlan on non-Antigravity sessions)
// - /agy image composer attachments & non-image subcommand attachment rejection
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { defaultConfig } from '../../../src/common/types.ts'
import { acpUpdateToAgyEvents, createAcpStreamState, describePermissionRequest, resolvePermissionOutcome } from '../../../src/features/acp/protocol.ts'
import type { AcpProcess } from '../../../src/features/acp/client.ts'
import { bindAcpPermissionBridge, mergeAddDirs } from '../../../src/features/acp/turn-format.ts'
import { agySlashCommandDefinitions } from '../../../src/host/agy-slash-commands.ts'
import { dispatchCommand } from '../../../src/host/commands/registry.ts'
import type { CommandDeps } from '../../../src/host/commands/command-context.ts'
import type { ImageRequest, ImageResult, ImageService } from '../../../src/host/image.ts'
import { syncStandaloneSchemaDoctor, type BridgeRegistryState } from '../../../src/host/mcp-bridge.ts'
import { teardownBridgeState } from '../../../src/host/mcp-bridge.ts'
import { validateConfigValue } from '../../../src/transport/http/routes/config.ts'

test('describePermissionRequest extracts toolName, callId, and reason cleanly', () => {
  const d1 = describePermissionRequest({
    toolCall: {
      toolCallId: 'tc-42',
      name: 'run_command',
      title: 'Execute build script',
      rawInput: { command: 'npm run build' },
    },
  })
  assert.equal(d1.toolName, 'run_command')
  assert.equal(d1.callId, 'tc-42')
  assert.match(d1.reason ?? '', /Execute build script/)
  assert.match(d1.reason ?? '', /npm run build/)

  const d2 = describePermissionRequest({ toolCall: { id: 'id-9', title: 'write_file' } })
  assert.equal(d2.toolName, 'write_file')
  assert.equal(d2.callId, 'id-9')
})

test('bindAcpPermissionBridge bridges approval decisions, falls back when unavailable, and fails closed on error', async () => {
  let registeredHandler: ((params: Record<string, unknown>) => Promise<unknown>) | undefined
  const fakeProc = {
    setPermissionHandler: (_sid: string, fn: ((params: Record<string, unknown>) => Promise<unknown>) | undefined) => {
      registeredHandler = fn
      return () => {
        if (registeredHandler === fn) registeredHandler = undefined
      }
    },
  } as unknown as AcpProcess

  const params = {
    toolCall: { toolCallId: 'call-1', name: 'write_file', rawInput: { path: 'a.ts' } },
    options: [
      { optionId: 'opt-allow', kind: 'allow_once' },
      { optionId: 'opt-deny', kind: 'reject_once' },
    ],
  }

  let nextOutcome: 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable' | 'throw' = 'allowed-once'
  const cleanup = bindAcpPermissionBridge(
    fakeProc,
    'sid-1',
    { permissionMode: 'accept-edits', sessionKey: 'sess-1', isAux: false, signal: undefined },
    {
      requestApproval: async () => {
        if (nextOutcome === 'throw') throw new Error('approval svc crashed')
        return nextOutcome
      },
    },
  )

  assert.ok(registeredHandler)
  assert.deepEqual(await registeredHandler!(params), resolvePermissionOutcome(params, 'allow'))
  nextOutcome = 'rejected'
  assert.deepEqual(await registeredHandler!(params), resolvePermissionOutcome(params, 'deny'))
  nextOutcome = 'cancelled'
  assert.deepEqual(await registeredHandler!(params), { outcome: 'cancelled' })
  nextOutcome = 'unavailable'
  assert.equal(await registeredHandler!(params), null)
  nextOutcome = 'throw'
  assert.deepEqual(await registeredHandler!(params), resolvePermissionOutcome(params, 'deny'))

  cleanup()
  assert.equal(registeredHandler, undefined)

  // Skip/plan/aux must never attach a permission handler.
  const noop = bindAcpPermissionBridge(
    fakeProc,
    'sid-2',
    { permissionMode: 'skip', sessionKey: 'sess-1', isAux: false, signal: undefined },
    { requestApproval: async () => 'allowed-once' },
  )
  assert.equal(registeredHandler, undefined)
  noop()
})

test('a DSH rejection is attributed to its tool call and preserves the upstream error', async () => {
  const state = createAcpStreamState()
  let handler: Parameters<AcpProcess['setPermissionHandler']>[1] | undefined
  const proc: Pick<AcpProcess, 'setPermissionHandler' | 'setPermissionDenier'> = {
    setPermissionHandler(_sid, fn) { handler = fn; return () => {} },
    setPermissionDenier: () => () => {},
  }
  const cleanup = bindAcpPermissionBridge(
    proc,
    'sid',
    { permissionMode: 'auto', sessionKey: 'session', isAux: false, signal: undefined },
    { requestApproval: async () => 'rejected' },
    state.dshApprovalRejections,
  )
  const params = {
    toolCall: { toolCallId: 'call-list', name: 'mcp_dsh-tools-123_list_agents' },
    options: [{ optionId: 'deny', kind: 'reject_once' }],
  }
  assert.ok(handler)
  assert.deepEqual(await handler(params), resolvePermissionOutcome(params, 'deny'))
  const toolError = (callId: string, error?: string) => {
    const [event] = acpUpdateToAgyEvents('sid', {
      sessionUpdate: 'tool_call_update', toolCallId: callId, status: 'failed',
      ...(error ? { rawOutput: { error } } : {}),
    }, state)
    assert.equal(event?.kind, 'step')
    return event?.tool?.error
  }
  assert.equal(toolError('same-batch'), 'tool execution failed')
  const denied = toolError('call-list', 'user denied permission')
  assert.match(denied ?? '', /DSH approval rejected this call.*never/)
  assert.match(denied ?? '', /user denied permission/)
  assert.equal(state.dshApprovalRejections.size, 0)
  cleanup()
})

test('mergeAddDirs, config validation, and /agy add-dir subcommand manage extra workspace roots', async () => {
  assert.deepEqual(
    mergeAddDirs([' /a ', '/b', ''], ['/b', '/c']),
    ['/a', '/b', '/c'],
  )
  assert.equal(validateConfigValue('addDirs', ['/valid/dir']), null)
  assert.match(validateConfigValue('addDirs', ['/bad\ndir']) ?? '', /control characters/)
  assert.match(validateConfigValue('addDirs', 'not-array') ?? '', /array of directory paths/)

  let currentDirs: string[] = []
  const deps: CommandDeps = {
    cfg: () => ({ ...defaultConfig(), addDirs: currentDirs }),
    bin: () => 'agy',
    version: () => '1.5.20',
    auth: () => null,
    catalog: () => ({} as never),
    store: () => ({} as never),
    lastRun: () => null,
    setOverride: (k, v) => {
      if (k === 'addDirs' && Array.isArray(v)) currentDirs = v as string[]
    },
    runDoctor: async () => '',
  }

  const absDir = tmpdir()
  const relErr = await dispatchCommand(deps, { sub: 'add-dir', arg: 'add', parts: ['add-dir', 'add', 'rel/path'], raw: '/agy add-dir add rel/path' })
  assert.equal(relErr.kind, 'error')

  const addRes = await dispatchCommand(deps, { sub: 'add-dir', arg: 'add', parts: ['add-dir', 'add', absDir], raw: `/agy add-dir add "${absDir}"` })
  assert.equal(addRes.kind, 'success')
  assert.deepEqual(currentDirs, [absDir])

  const listRes = await dispatchCommand(deps, { sub: 'add-dirs', arg: 'list', parts: ['add-dirs', 'list'], raw: '/agy add-dirs list' })
  assert.equal(listRes.kind, 'success')
  assert.ok((listRes.text ?? '').includes(absDir))

  const rmRes = await dispatchCommand(deps, { sub: 'add-dir', arg: 'remove', parts: ['add-dir', 'remove', absDir], raw: `/agy add-dir remove ${absDir}` })
  assert.equal(rmRes.kind, 'success')
  assert.deepEqual(currentDirs, [])

  currentDirs = [absDir]
  const clearRes = await dispatchCommand(deps, { sub: 'add-dir', arg: 'clear', parts: ['add-dir', 'clear'], raw: '/agy add-dir clear' })
  assert.equal(clearRes.kind, 'success')
  assert.deepEqual(currentDirs, [])
})

test('syncStandaloneSchemaDoctor wraps foreign stdio servers when mcpBridge is off and restores on disable/teardown', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-standalone-doctor-'))
  try {
    const shim = join(dir, 'mcp-sanitize.mjs')
    writeFileSync(shim, '// dummy shim\n', 'utf8')
    const cfgFile = join(dir, 'mcp_config.json')
    writeFileSync(cfgFile, JSON.stringify({
      mcpServers: {
        godot: { command: 'npx', args: ['-y', '@tugcantopaloglu/godot-mcp'] },
      },
    }, null, 2), 'utf8')

    const state: BridgeRegistryState = { bridge: null, restores: [] }
    syncStandaloneSchemaDoctor(state, [cfgFile], {
      enabled: true,
      shimScript: shim,
      nodeBin: process.execPath,
      isElectron: false,
    })
    const wrapped = JSON.parse(readFileSync(cfgFile, 'utf8')) as { mcpServers: { godot: { command: string; args: string[]; env?: Record<string, string> } } }
    assert.equal(wrapped.mcpServers.godot.command, process.execPath)
    assert.deepEqual(wrapped.mcpServers.godot.args, [shim])
    assert.ok(wrapped.mcpServers.godot.env?.DSH_AGY_MCP_TARGET)

    await teardownBridgeState(state)
    const restored = JSON.parse(readFileSync(cfgFile, 'utf8')) as { mcpServers: { godot: { command: string; args: string[]; env?: Record<string, string> } } }
    assert.equal(restored.mcpServers.godot.command, 'npx')
    assert.deepEqual(restored.mcpServers.godot.args, ['-y', '@tugcantopaloglu/godot-mcp'])
    assert.equal(restored.mcpServers.godot.env?.DSH_AGY_MCP_TARGET, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('/aplan does not arm forcedPlan or enter planMode on non-Antigravity sessions', async () => {
  const armed: string[] = []
  let enteredPlan = 0
  const defs = agySlashCommandDefinitions({
    deps: () => ({} as CommandDeps),
    armForcedPlan: (sid) => armed.push(sid),
    planMode: () => ({ enter: () => { enteredPlan++ } }),
  })
  const aplan = defs.find((d) => d.name === 'aplan')!

  const nonAgyRes = await aplan.handler({
    commandId: 'cmd-1' as never,
    rawInput: 'design api',
    attachments: [],
    signal: new EventEmitter() as never,
    agent: {
      id: 'sess-deepseek',
      options: { provider: 'deepseek' },
      followup: () => {},
    } as never,
  })
  assert.equal(nonAgyRes.kind, 'error')
  assert.deepEqual(armed, [])
  assert.equal(enteredPlan, 0)

  let forwarded = ''
  const agyRes = await aplan.handler({
    commandId: 'cmd-2' as never,
    rawInput: 'design api',
    attachments: [],
    signal: new EventEmitter() as never,
    agent: {
      id: 'sess-agy',
      options: { provider: 'antigravity' },
      followup: (msg: { content?: Array<{ text?: string }> }) => { forwarded = msg.content?.[0]?.text ?? '' },
    } as never,
  })
  assert.equal(agyRes.kind, 'success')
  assert.deepEqual(armed, ['sess-agy'])
  assert.equal(enteredPlan, 1)
  assert.equal(forwarded, '/plan design api')
})

test('/agy image stages pasted composer image attachments and non-image subcommands reject them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-cmd-img-'))
  try {
    const seen: ImageRequest[] = []
    const deps: CommandDeps = {
      cfg: () => defaultConfig(),
      bin: () => 'agy',
      version: () => '1.5.20',
      auth: () => null,
      catalog: () => ({} as never),
      store: () => ({} as never),
      lastRun: () => null,
      setOverride: () => {},
      runDoctor: async () => '',
      mediaDir: () => dir,
      readImage: async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      imageService: () => ({
        generate: async (req: ImageRequest): Promise<ImageResult> => {
          seen.push(req)
          return {
            ok: true, path: join(dir, 'out.png'), mime: 'image/png', width: 512, height: 512,
            aspectRatio: '1:1', bytes: 128, name: 'out', prompt: req.prompt, model: 'gemini-4-hydrogen',
            effort: 'medium', durationMs: 50, attempts: 1,
          }
        },
      }) as unknown as ImageService,
    }

    const att = [{ type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: 4, width: 1, height: 1, name: 'paste.png' } }]
    const okRes = await dispatchCommand(deps, {
      sub: 'image',
      arg: 'recolor',
      parts: ['image', 'recolor', 'blue'],
      raw: '/agy image recolor blue',
      invocation: { attachments: att } as never,
    })
    assert.equal(okRes.kind, 'success')
    assert.equal(seen.length, 1)
    assert.equal(seen[0]?.imagePaths?.length, 1)
    assert.ok(seen[0]!.imagePaths![0]!.endsWith('.png'))

    const rejected = await dispatchCommand(deps, {
      sub: 'status',
      arg: '',
      parts: ['status'],
      raw: '/agy status',
      invocation: { attachments: att } as never,
    })
    assert.equal(rejected.kind, 'error')
    assert.match(rejected.text ?? '', /does not accept image attachments/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
