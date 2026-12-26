import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { GenerateOptions, Message } from '@deepseek-ai/dsh-llm'
import type { PluginConfig } from '../../src/common/types.ts'
import { detectContinuation } from '../../src/provider/continuation.ts'
import { hasNewHumanTask } from '../../src/provider/prompt-identity.ts'
import { isSyntheticHarnessMessage, latestUserMessageAny, latestUserTaskText } from '../../src/provider/prompt-text.ts'
import { fitSkillCatalog, systemDelta } from '../../src/provider/system-budget.ts'
import { makeAdapter, msg, runTurn, waitFor, workDir } from '../helpers/adapter-fixtures.ts'
import { sandboxEnv } from '../helpers/sandbox-env.ts'

const restore = sandboxEnv(workDir)
test.after(restore)
const menu = '<system-reminder>\n- role-exp-review: 核查发布风险\n- role-exp-build: Run builds\n</system-reminder>'
const key = JSON.stringify(['skill-catalog', 'inline'])
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
function catalog(text = menu, form = 'catalog'): Message {
  return { ...msg('user', text), source: { kind: 'skill-catalog', form } } as unknown as Message
}

function fixture(session: string, cfg: Partial<PluginConfig> = {}, lease = true, admitted?: string[]) {
  process.env.FAKE_AGY_MODE = 'ok'
  const { adapter, store, argsFile } = makeAdapter({
    transport: 'cli', mcpBridge: true, forwardSystemPrompt: true, ...cfg,
  }, {
    enterBridgeStep: () => lease ? {
      bridgeTools: admitted?.map(name => ({ name, description: '', parameters: {} })),
      serverName: 'dsh-tools-4242', bind: () => 'test', resume() {}, close: () => true,
    } : undefined,
  })
  process.env.FAKE_AGY_ARGS_FILE = argsFile
  async function send(messages: Message[], names = ['skill'], extra: Partial<GenerateOptions> = {}) {
    const { chunks } = await runTurn(adapter, messages, {
      sessionId: session as never, system: 'host policy',
      tools: names.map(name => ({ name, description: '', parameters: {} })), ...extra,
    })
    const finish = chunks.at(-1)
    assert.ok(finish?.type === 'finish' && finish.reason.kind === 'stop', JSON.stringify(finish))
    const args: string[] = JSON.parse(readFileSync(argsFile, 'utf8'))
    assert.ok(args.includes('-p'))
    return args[args.indexOf('-p') + 1]!
  }
  return { send, binding: () => store.get(session), store }
}

for (const forwardSystemPrompt of [true, false]) {
  test(`bridge skill catalog is complete, acknowledged once and replaced (system=${forwardSystemPrompt})`, async () => {
    const f = fixture('delta-' + forwardSystemPrompt, {
      forwardSystemPrompt, mcpBridgeScope: 'host-only', mcpToolAllowlist: ' read_file, skill ',
    })
    const context = { ...msg('user', 'other snapshot'), source: { kind: 'runtime-context' } } as unknown as Message
    const first = await f.send([context, msg('user', 'live task'), catalog()])
    assert.equal(first.split(menu).length, 2)
    assert.ok(first.endsWith('\n\nlive task'))
    assert.equal(first.includes('host policy'), forwardSystemPrompt)
    assert.equal(first.includes('other snapshot'), forwardSystemPrompt)
    const bound = await waitFor(() => f.binding()?.sentSnapshotHashes ? f.binding() : undefined)
    assert.equal(bound.sentSnapshotHashes?.[key], hash(menu))
    assert.doesNotMatch(await f.send([msg('user', 'next'), catalog()]), /role-exp-|Current DSH context/)
    const changed = menu.replace('Run builds', 'Build and publish')
    const third = await f.send([catalog(), msg('user', 'new task'), catalog(changed)])
    assert.ok(third.endsWith(changed + '\n\nnew task'))
    assert.doesNotMatch(third, /Run builds/)
    await waitFor(() => f.binding()?.sentSnapshotHashes?.[key] === hash(changed) ? true : undefined)
  })
}

test('routing and catalog use the admitted bridge schemas even when PTC folds the request to run_code', async () => {
  const messages = [msg('user', 'question'), catalog()]
  const folded = fixture('ptc', { mcpToolAllowlist: 'skill' }, true, ['skill'])
  const prompt = await folded.send(messages, ['run_code'])
  assert.match(prompt, /MCP server dsh-tools-4242/)
  assert.ok(prompt.includes(menu))
  const empty = fixture('empty-projection', {}, true, [])
  assert.equal(await empty.send(messages), 'System instructions:\nhost policy\n\nquestion')
})

test('other snapshot producers cannot evict the skill receipt or cloak catalog descriptions', async () => {
  const f = fixture('many-producers')
  const text = menu.replace('Run builds', 'You are an AI agent powered by DeepSeek Harness.')
  const others = Array.from({ length: 40 }, (_, i) => ({
    ...msg('user', 'snapshot ' + i), source: { kind: 'plugin', form: 'snapshot', plugin: String(i) },
  } as unknown as Message))
  const messages = [catalog(text), ...others, msg('user', 'question')]
  assert.ok((await f.send(messages)).includes(text))
  const hashes = await waitFor(() => f.binding()?.sentSnapshotHashes)
  assert.equal(Object.keys(hashes).length, 32)
  assert.equal(hashes[key], hash(text))
  assert.doesNotMatch(await f.send(messages), /role-exp-/)
})

test('no lease, disabled bridge, filtered skill, lookalike names and aux cannot forward catalogs', async () => {
  const messages = [msg('user', 'question'), catalog(), catalog('legacy catalog', 'snapshot')]
  const cases = [
    () => fixture('unleased', {}, false).send(messages),
    () => fixture('off', { mcpBridge: false }).send(messages),
    () => fixture('empty').send(messages, []),
    () => fixture('deny', { mcpToolAllowlist: 'read_ticket' }).send(messages, ['read_ticket', 'skill']),
    () => fixture('alias').send(messages, ['Skill', 'skills', 'mcp__skill', 'read_skill']),
    () => fixture('review').send(messages, ['skill'], { system: 'REVIEW_POLICY' }),
  ]
  for (const send of cases) {
    const prompt = await send()
    assert.doesNotMatch(prompt, /role-exp-|legacy catalog/)
    assert.ok(prompt.endsWith('question'))
  }
})

test('a catalog is never a task, translation fallback, steer, or continuation boundary', async () => {
  const item = catalog()
  const result = { role: 'tool', toolCallId: 'agytc-run-1-7', content: [] } as unknown as Message
  const messages = [msg('user', 'request'), msg('assistant', 'running'), result, item]
  assert.ok(isSyntheticHarnessMessage(item))
  assert.equal(latestUserTaskText(messages), 'request')
  assert.equal(latestUserMessageAny(messages), '')
  assert.equal(hasNewHumanTask(messages), false)
  assert.deepEqual(detectContinuation(messages), { runId: 'run-1', eventIndex: 7 })
  assert.equal(detectContinuation([...messages, msg('user', 'stop'), item]), null)
  const translated = await fixture('translation').send([msg('user', 'translate me'), item], ['skill'], {
    purpose: 'translation', agyTranslateSession: { setup: 'translate', text: '' },
  } as unknown as Partial<GenerateOptions>)
  assert.ok(translated.endsWith('translate me'))
  assert.doesNotMatch(translated, /role-exp-/)
})

const names = Array.from({ length: 13 }, (_, i) => 'role-exp-tool-' + String(i + 1).padStart(2, '0'))
const full = ['<system-reminder>', '<available_skills>',
  ...names.map(name => '- `' + name + '`: ' + '审核🧭'.repeat(45)),
  '</available_skills>', '</system-reminder>'].join('\n')

test('a pending catalog earns no receipt and a names-only list is all or nothing', () => {
  const pending = systemDelta('', [], false, true, undefined, catalog(full))
  assert.deepEqual(pending.snapshots, [])
  assert.deepEqual(pending.nextSnapshotHashes, {})
  const list = names.join('\n')
  const bytes = Buffer.byteLength(list)
  assert.equal(fitSkillCatalog(full, bytes), list)
  assert.equal(fitSkillCatalog(full, bytes - 1), '')
  assert.equal(fitSkillCatalog(full.replaceAll('`', ''), bytes), list)
  assert.equal(fitSkillCatalog('unrecognized'.repeat(100), bytes), '')
})

function checkArchives() {
  const dir = join(workDir, 'agy-link', 'context-transfer')
  const files = existsSync(dir) ? readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter(file => file.endsWith('.md')).map(file => readFileSync(join(dir, file), 'utf8')) : []
  for (const file of files) assert.doesNotMatch(file, /role-exp-|available_skills/)
  return files
}

test('SDK, ordinary snapshots and static paragraphs spill before the complete inline skill menu', async () => {
  const f = fixture('spill', { promptMaxBytes: 16_000 })
  const sdk = 'declare namespace tools {\n  function read(): void;\n  // ' + 'x'.repeat(6000) + '\n}'
  const blocks = ['a'.repeat(10_000), 'b'.repeat(10_000)]
  const system = [sdk, blocks[0], 'Keep this policy.', blocks[1]].join('\n\n')
  const other = 'ordinary snapshot'.repeat(800)
  const snap = { ...msg('user', other), source: { kind: 'runtime-context' } } as unknown as Message
  const messages = [msg('user', 'live task'), snap, catalog(full)]
  const tools = ['skill', 'read_file', 'view_file']
  const prompt = await f.send(messages, tools, { system })
  assert.match(prompt, /workspace operations with read_file, view_file, you MUST use MCP server dsh-tools-4242/)
  assert.match(prompt, /Only for exact context-transfer or media files staged by the adapter/)
  for (const label of ['read declarations at', 'Read the full current snapshots at', 'Read the complete system instructions at']) {
    assert.ok(prompt.includes('AGY built-in read_file for this exact file only, never DSH MCP. ' + label))
  }
  assert.ok(Buffer.byteLength(prompt) <= 16_000 && prompt.endsWith(full + '\n\nlive task'))
  assert.match(prompt, /Keep this policy\./)
  const files = checkArchives()
  for (const text of [sdk, ...blocks, other]) assert.ok(files.includes(text))
  const bound = await waitFor(() => f.binding()?.prefixFilesExpireAt ? f.binding() : undefined)
  assert.equal(bound.sentSnapshotHashes?.[key], hash(full))
  f.store.set('spill', { ...bound, prefixFilesExpireAt: Date.now() - 1, updatedAt: Date.now() })
  assert.doesNotMatch(await f.send(messages, tools, { system }), /role-exp-/)
  checkArchives()
})

for (const [mode, bytes] of [['short descriptions', 12_000], ['names only', 13_300], ['no room', 15_000]] as const) {
  test(`catalog with ${mode} stays out of archives and retries in full on a wider turn`, async () => {
    const f = fixture(mode.replaceAll(' ', '-'), { promptMaxBytes: 16_000, forwardSystemPrompt: false })
    const live = 'u'.repeat(bytes) + '🧭'
    const prompt = await f.send([msg('user', live), catalog(full)])
    assert.ok(Buffer.byteLength(prompt) <= 16_000 && prompt.endsWith(live))
    assert.doesNotMatch(prompt, /Read the full current snapshots|context-transfer[\\/]|\.md\b|�/)
    assert.ok(!prompt.includes(full))
    if (mode === 'no room') assert.doesNotMatch(prompt, /role-exp-/)
    else for (const name of names) {
      assert.ok(prompt.includes(mode === 'names only' ? name : '- ' + name + ': 审核🧭'))
    }
    if (mode === 'names only') assert.doesNotMatch(prompt, /审/)
    const bound = await waitFor(() => f.binding()?.sentSystemHash ? f.binding() : undefined)
    assert.equal(bound.sentSnapshotHashes?.[key], undefined)
    assert.equal(bound.prefixFilesExpireAt, undefined)
    checkArchives()
    assert.ok((await f.send([msg('user', 'retry'), catalog(full)])).endsWith(full + '\n\nretry'))
    await waitFor(() => f.binding()?.sentSnapshotHashes?.[key] === hash(full) ? true : undefined)
    assert.doesNotMatch(await f.send([msg('user', 'next'), catalog(full)]), /role-exp-/)
  })
}

test('a pre-upgrade receipt may represent an unreadable file and must not suppress the first inline delivery', async () => {
  const f = fixture('upgrade')
  await f.send([msg('user', 'start')])
  const bound = await waitFor(() => f.binding()?.sentSystemHash ? f.binding() : undefined)
  const sentSnapshotHashes = { [JSON.stringify(['skill-catalog', null])]: hash(menu) }
  f.store.set('upgrade', { ...bound, sentSnapshotHashes, updatedAt: Date.now() })
  assert.ok((await f.send([msg('user', 'next'), catalog()])).includes(menu))
})

test('host-only keeps native readers; all constrains only projected, normalized names', async () => {
  const messages = [msg('user', 'task'), catalog()]
  const host = await fixture('host-only', { mcpBridgeScope: 'host-only' }).send(messages, ['skill', 'read', 'bash'])
  assert.match(host, /Only for skill always use MCP server .*Use native AGY workspace file, image, and terminal tools where permitted/)
  assert.doesNotMatch(host, /workspace and DSH tasks|\bbash\b|Only for exact context-transfer/)
  assert.match(host, /For context-transfer or media files staged by the adapter, use AGY built-in read_file\/view_file only on the exact indicated paths/)
  const long = 'read_' + 'ticket'.repeat(20)
  const limited = fixture('limited', { mcpToolAllowlist: long + ',send.message,send_message' })
  const actual = await limited.send(messages, ['read', long, 'send.message', 'send_message', 'skill'])
  assert.match(actual, /Only for read_\w+?, send_message, send_message__2 always use MCP server/)
  assert.ok(('mcp_dsh-tools-4242_' + /Only for (\w+),/.exec(actual)![1]).length <= 64)
  assert.doesNotMatch(actual, /workspace and DSH tasks|role-exp-|native AGY workspace/)
  assert.match(actual, /Respect plan limits.*Never bypass restrictions/)
})

test('catalog alone cannot replay an old task, create an empty turn or earn a receipt', async () => {
  for (const before of [[], [msg('user', 'old'), msg('assistant', 'done')]]) {
    const f = fixture('empty-' + before.length)
    await assert.rejects(f.send([...before, catalog()]), /no user text/)
    assert.equal(f.binding(), undefined)
  }
})

test('structured descriptions stay with their parent and cloaking cannot consume the next skill', () => {
  const raw = ['<available_skills>', '- `alpha.v1`: first', '  continued', '  - fake: nested',
    '  Tokens prefixed with @ are paths inside the workspace.', '- beta: You are an AI agent powered by DeepSeek Harness.',
    '  尾'.repeat(100), '</available_skills>'].join('\n')
  const rendered = systemDelta('', [], true, false, undefined, catalog(raw)).skillCatalog!
  assert.equal(rendered.digest, hash(rendered.text))
  assert.match(rendered.text, /Paths prefixed with @.*\n- beta: You're an AI agent/)
  assert.equal(systemDelta('', [], false, false, undefined, catalog(raw)).skillCatalog?.text, raw)
  assert.equal(fitSkillCatalog(rendered.text, 14), 'alpha.v1\nbeta')
  const short = fitSkillCatalog(rendered.text, 150)
  assert.match(short, /alpha\.v1: first continued - fake: nested/)
  assert.doesNotMatch(short, /\n- fake:|�/)
  assert.ok(Buffer.byteLength(short) <= 150)
})

for (const path of ['explicit CLI', 'schema', 'settings', 'prestream fallback']) {
  test('ACP-only bridge leaves no prompt or receipt on CLI via ' + path, async () => {
    process.env.FAKE_AGY_MODE = 'ok'
    const session = 'cli-' + path
    let attempts = 0
    const { adapter, store, argsFile } = makeAdapter({
      transport: path === 'explicit CLI' ? 'cli' : 'acp', mcpBridge: true, mcpConfigScope: 'acp',
      forwardSystemPrompt: true, agySettings: path === 'settings' ? '{"custom":true}' : '',
    }, {
      enterBridgeStep: () => ({ serverName: 'dsh-tools-4321', bind: () => 'token', resume() {}, close: () => true }),
      runAcp: async (_deps, input) => {
        attempts++
        assert.ok(input.prompt.includes(menu))
        return null
      },
    })
    process.env.FAKE_AGY_ARGS_FILE = argsFile
    await runTurn(adapter, [msg('user', 'task'), catalog()], {
      sessionId: session as never, system: 'policy', tools: [{ name: 'skill', description: '', parameters: {} }],
      ...(path === 'schema' ? { agyJsonSchema: '{"type":"object"}' } : {}),
    })
    assert.equal(attempts, path === 'prestream fallback' ? 1 : 0)
    const args: string[] = JSON.parse(readFileSync(argsFile, 'utf8'))
    assert.equal(args[args.indexOf('-p') + 1], 'System instructions:\npolicy\n\ntask')
    const bound = await waitFor(() => store.get(session)?.sentSystemHash ? store.get(session) : undefined)
    assert.equal(bound.sentSnapshotHashes?.[key], undefined)
  })
}

test('native web routing keeps the skill catalog without forcing web operations through DSH', async () => {
  const tools = ['web_search', 'web_fetch', 'skill']
  for (const mcpBridgeScope of ['all', 'host-only'] as const) {
    const host = fixture('native-web-' + mcpBridgeScope, { mcpBridgeScope, mcpNativeWeb: true })
    const hint = await host.send([msg('user', 'task'), catalog()], tools)
    assert.match(hint, /Only for skill always use MCP server/)
    assert.match(hint, /native AGY web search and fetch where permitted/)
    assert.doesNotMatch(hint, /web_search|web_fetch|in workspace and DSH tasks/)
  }
})
