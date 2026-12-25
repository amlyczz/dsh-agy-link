// Multi-folder DSH workspace propagation (v0.4.0-alpha.1+):
// extra directories must flow to `--add-dir` / ACP `additionalDirectories`, and
// their paths must reach the model once (watermarked) even when
// `forwardSystemPrompt` is false.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import type { Message } from '@deepseek-ai/dsh-llm'
import { defaultConfig } from '../../src/common/types.ts'
import { resolveCallContext } from '../../src/provider/call-context.ts'
import { extractRuntimeWorkspaceDirs, WORKSPACE_DIRS_SECTION_NAME, WORKSPACE_DIRS_SNAPSHOT_KEY } from '../../src/provider/workspace-dirs.ts'
import { makeAdapter, msg, runTurn, waitFor, workDir } from '../helpers/adapter-fixtures.ts'
import { sandboxEnv } from '../helpers/sandbox-env.ts'

const restore = sandboxEnv(workDir)
test.after(restore)

function runtimeContext(dirs: readonly string[], extraSection = 'Working directory: /repo/main'): Message {
  const other = dirs.length > 0 ? `Other directories of this session: ${JSON.stringify(dirs)}.` : ''
  const sections = [
    { name: 'working-directory', text: extraSection },
    ...(other ? [{ name: WORKSPACE_DIRS_SECTION_NAME, text: other }] : []),
  ]
  const body = sections.map((s) => s.text).join('\n\n')
  return {
    ...msg('user', `<system-reminder>\nThe following information describes your current session:\n\n${body}\n</system-reminder>`),
    source: { kind: 'runtime-context', form: 'snapshot', sections },
  } as unknown as Message
}

function addDirsFromArgs(args: readonly string[]): string[] {
  const dirs: string[] = []
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === '--add-dir') dirs.push(args[i + 1]!)
  }
  return dirs
}

test('extractRuntimeWorkspaceDirs reads structured sections and falls back to plain runtime-context text', () => {
  assert.deepEqual(extractRuntimeWorkspaceDirs([runtimeContext(['/a', '/b'])]), ['/a', '/b'])
  assert.deepEqual(extractRuntimeWorkspaceDirs([runtimeContext(['/a']), runtimeContext(['/c'])]), ['/c'])
  assert.deepEqual(extractRuntimeWorkspaceDirs([runtimeContext(['/a']), runtimeContext([])]), [])
  const legacy = {
    ...msg('user', '<system-reminder>\nOther directories of this session: ["/legacy/one","/legacy/two"].\n</system-reminder>'),
    source: { kind: 'runtime-context', form: 'snapshot' },
  } as unknown as Message
  assert.deepEqual(extractRuntimeWorkspaceDirs([legacy]), ['/legacy/one', '/legacy/two'])
  const unrelated = { ...msg('user', 'other snapshot'), source: { kind: 'runtime-context' } } as unknown as Message
  assert.deepEqual(extractRuntimeWorkspaceDirs([unrelated]), [])
})

test('resolveCallContext populates workspaceDirs for chat and suppresses them for pinned root or neutral aux', () => {
  const cfg = defaultConfig()
  const base = {
    bin: '/usr/bin/agy',
    sessionCwd: () => '/repo/main',
    sessionWorkspaceDirs: () => ['/repo/main', '/repo/extra-1', '/repo/extra-2'],
    warnOnce: () => {},
  }
  const chat = resolveCallContext({
    ...base,
    cfg,
    options: { provider: 'antigravity', model: 'gemini', messages: [], sessionId: 's1' as never },
  })
  assert.deepEqual(chat.workspaceDirs, ['/repo/extra-1', '/repo/extra-2'])

  const pinned = resolveCallContext({
    ...base,
    cfg: { ...cfg, workspaceRoot: '/pinned/root' },
    options: { provider: 'antigravity', model: 'gemini', messages: [], sessionId: 's1' as never },
  })
  assert.deepEqual(pinned.workspaceDirs, [])

  const title = resolveCallContext({
    ...base,
    cfg,
    options: { provider: 'antigravity', model: 'gemini', purpose: 'session-title', messages: [], sessionId: 's1' as never },
  })
  assert.equal(title.neutralAuxWorkspace, true)
  assert.deepEqual(title.workspaceDirs, [])
})

test('forwardSystemPrompt=false mounts multi-folder workspace dirs and watermarks the path notice across turns', async () => {
  process.env.FAKE_AGY_MODE = 'ok'
  let extraDirs = ['/repo/extra-a', '/repo/extra-b']
  const { adapter, store, argsFile } = makeAdapter(
    { transport: 'cli', forwardSystemPrompt: false, cloakSystemPrompt: false },
    {
      sessionCwd: () => workDir,
      sessionWorkspaceDirs: () => extraDirs,
    },
  )
  process.env.FAKE_AGY_ARGS_FILE = argsFile

  async function send(user: string, extraMessages: Message[] = []) {
    await runTurn(adapter, [...extraMessages, msg('user', user)], {
      system: 'secret host instructions',
      sessionId: 'multi-ws-off' as never,
    })
    const args: string[] = JSON.parse(readFileSync(argsFile, 'utf8'))
    return { args, addDirs: addDirsFromArgs(args), prompt: args[args.indexOf('-p') + 1]! }
  }

  // Turn 1: mounts all dirs and forwards only the other-directories notice (not host instructions or other snapshots).
  const first = await send('list files', [runtimeContext(extraDirs, 'unrelated runtime fact')])
  assert.deepEqual(first.addDirs, [workDir, '/repo/extra-a', '/repo/extra-b'])
  assert.ok(first.prompt.includes('Other directories of this session: ["/repo/extra-a","/repo/extra-b"].'))
  assert.ok(!first.prompt.includes('secret host instructions'))
  assert.ok(!first.prompt.includes('unrelated runtime fact'))
  await waitFor(() => store.get('multi-ws-off')?.sentSnapshotHashes?.[WORKSPACE_DIRS_SNAPSHOT_KEY])

  // Turn 2: unchanged dirs keep `--add-dir` grants and send zero duplicate notice bytes.
  const second = await send('follow up', [runtimeContext(extraDirs)])
  assert.deepEqual(second.addDirs, [workDir, '/repo/extra-a', '/repo/extra-b'])
  assert.equal(second.prompt, 'follow up')

  // Turn 3: adding/removing a folder updates `--add-dir` and sends only the updated notice.
  extraDirs = ['/repo/extra-a', '/repo/extra-c']
  const third = await send('check new folder', [runtimeContext(extraDirs)])
  assert.deepEqual(third.addDirs, [workDir, '/repo/extra-a', '/repo/extra-c'])
  assert.ok(third.prompt.includes('Other directories of this session: ["/repo/extra-a","/repo/extra-c"].'))

  // Turn 4: removing all extra folders sends an empty-list update once; Turn 5 sends zero bytes.
  extraDirs = []
  const fourth = await send('after removal', [runtimeContext([])])
  assert.deepEqual(fourth.addDirs, [workDir])
  assert.ok(fourth.prompt.includes('Other directories of this session: [].'))
  const fifth = await send('steady empty', [runtimeContext([])])
  assert.equal(fifth.prompt, 'steady empty')
})

test('forwardSystemPrompt=true mounts extra dirs without duplicating Other directories in the prompt', async () => {
  process.env.FAKE_AGY_MODE = 'ok'
  const extraDirs = ['/repo/extra-x']
  const { adapter, argsFile } = makeAdapter(
    { transport: 'cli', forwardSystemPrompt: true, cloakSystemPrompt: false },
    {
      sessionCwd: () => workDir,
      sessionWorkspaceDirs: () => extraDirs,
    },
  )
  process.env.FAKE_AGY_ARGS_FILE = argsFile

  await runTurn(adapter, [runtimeContext(extraDirs), msg('user', 'inspect both')], {
    system: 'host policy',
    sessionId: 'multi-ws-on' as never,
  })
  const args: string[] = JSON.parse(readFileSync(argsFile, 'utf8'))
  const prompt = args[args.indexOf('-p') + 1]!
  assert.deepEqual(addDirsFromArgs(args), [workDir, '/repo/extra-x'])
  assert.equal(prompt.split('Other directories of this session:').length, 2, 'must not duplicate the runtime-context line')
})

test('ACP transport receives multi-folder workspace dirs via input.addDirs even from runtime-context fallback', async () => {
  process.env.FAKE_AGY_MODE = 'ok'
  let seenAddDirs: readonly string[] = []
  const { adapter } = makeAdapter(
    { transport: 'acp', forwardSystemPrompt: false, cloakSystemPrompt: false },
    {
      sessionCwd: () => workDir,
      runAcp: async (_deps, input) => {
        seenAddDirs = [...input.addDirs]
        return null
      },
    },
  )
  await runTurn(adapter, [runtimeContext(['/repo/fallback-dir']), msg('user', 'check acp')], {
    sessionId: 'multi-ws-acp' as never,
  })
  assert.deepEqual(seenAddDirs, [workDir, '/repo/fallback-dir'])
})
