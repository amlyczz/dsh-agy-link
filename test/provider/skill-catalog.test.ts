import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
import { test } from 'node:test'
import type { GenerateOptions, Message } from '@deepseek-ai/dsh-llm'
import type { PluginConfig } from '../../src/common/types.ts'
import { detectContinuation } from '../../src/provider/continuation.ts'
import { hasNewHumanTask } from '../../src/provider/prompt-identity.ts'
import { isSyntheticHarnessMessage, latestUserMessageAny, latestUserTaskText } from '../../src/provider/prompt-text.ts'
import { makeAdapter, msg, runTurn, waitFor, workDir } from '../helpers/adapter-fixtures.ts'
import { sandboxEnv } from '../helpers/sandbox-env.ts'

const restore = sandboxEnv(workDir)
test.after(restore)
const menu = '<system-reminder>\n- role-exp-review: 核查发布风险\n- role-exp-build: Run builds\n</system-reminder>'
const key = JSON.stringify(['skill-catalog', null])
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

test('oversize skill-only prefix spills intact and renews without crowding out the live task', async () => {
  const f = fixture('spill', { promptMaxBytes: 16_000, forwardSystemPrompt: false })
  const large = catalog(menu.repeat(300))
  const live = '问题'.repeat(2000) + '🧭'
  const prompt = await f.send([msg('user', live), large])
  assert.ok(Buffer.byteLength(prompt) <= 16_000 && prompt.endsWith(live))
  const path = /Read the full current snapshots at (.+\.md)/.exec(prompt)?.[1]
  assert.ok(path)
  assert.equal(readFileSync(path, 'utf8'), menu.repeat(300))
  const bound = await waitFor(() => f.binding()?.prefixFilesExpireAt ? f.binding() : undefined)
  rmSync(path)
  f.store.set('spill', { ...bound, prefixFilesExpireAt: Date.now() - 1, updatedAt: Date.now() })
  const next = await f.send([msg('user', 'next'), large])
  assert.doesNotMatch(next, /role-exp-|Read the full current snapshots|host policy/)
  assert.equal(readFileSync(path, 'utf8'), menu.repeat(300))
})
