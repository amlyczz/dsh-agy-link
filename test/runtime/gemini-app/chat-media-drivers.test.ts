import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { GeminiAppAccount } from '../../../src/common/gemini-app-types.ts'
import { buildHandoffJobSpec } from '../../../src/domain/gemini-app/handoff-contract.ts'
import { MacOsGeminiDriver } from '../../../src/runtime/gemini-app/driver-macos.ts'
import { RemoteGeminiWorkerDriver } from '../../../src/runtime/gemini-app/driver-remote.ts'
import { WindowsGeminiDriver } from '../../../src/runtime/gemini-app/driver-windows.ts'
import {
  buildMacOsChatDispatchJxa,
  buildMacOsPollChatMediaJxa,
  parseMacOsChatMediaPoll,
} from '../../../src/runtime/gemini-app/macos-chat-ax.ts'
import {
  buildWindowsChatMediaDispatchPs,
  buildWindowsChatMediaPollPs,
  ensureWindowsIsolatedDownloadPrefs,
  parseWindowsChatMediaPoll,
} from '../../../src/runtime/gemini-app/windows-chat-media.ts'

const MAC_ACC: GeminiAppAccount = {
  id: 'gapp_mac',
  alias: 'Mac Gemini',
  enabled: true,
  driverKind: 'local-macos',
  totalTasks: 0,
  successfulTasks: 0,
  failedTasks: 0,
  createdAt: 1,
}

test('macOS Chat JXA targets chat-input-mode-ask, detects NSSavePanel takeover, and parses poll snapshot', async () => {
  const dispatchScript = buildMacOsChatDispatchJxa({
    processName: 'Gemini',
    promptText: 'A cinematic ocean wave',
    chatTool: 'video',
  })
  assert.match(dispatchScript, /chat-input-mode-ask/)
  assert.match(dispatchScript, /Create videos/)
  assert.match(dispatchScript, /添加文件和工具/)

  const pollScript = buildMacOsPollChatMediaJxa({
    processName: 'Gemini',
    chatTool: 'deep_research',
    autoConfirmResearch: true,
  })
  assert.match(pollScript, /Start research/)
  assert.match(pollScript, /NSSavePanel/)

  const parsedTakeover = parseMacOsChatMediaPoll(JSON.stringify({
    phase: 'awaiting_takeover',
    isGenerating: false,
    errorMessage: 'NSSavePanel is open',
  }))
  assert.equal(parsedTakeover?.phase, 'awaiting_takeover')
  assert.match(parsedTakeover?.errorMessage ?? '', /NSSavePanel/)

  const seenArgs: string[][] = []
  const driver = new MacOsGeminiDriver({
    platform: 'darwin',
    homeDir: '/tmp/fake-home',
    fileExists: () => true,
    runCommand: async (_cmd, args) => {
      seenArgs.push([...args])
      if (args.some((a) => a.includes('hasSavePanel'))) {
        return { stdout: JSON.stringify({ phase: 'completed', isGenerating: false, hasDownloadButton: true, downloadTriggered: true }), stderr: '', exitCode: 0 }
      }
      return { stdout: '{"ok":true}', stderr: '', exitCode: 0 }
    },
  })

  const spec = buildHandoffJobSpec('/tmp/ws', 'job-1')
  await driver.dispatchTask({ spec, account: MAC_ACC, promptText: 'Draw a mountain', appMode: 'chat', chatTool: 'image' })
  assert.ok(seenArgs[0]!.some((a) => a.includes('chat-input-mode-ask')))
  const poll = await driver.pollChatMediaTurn({ account: MAC_ACC, chatTool: 'image', prevRespCount: 0, triggerDownload: true })
  assert.equal(poll?.phase, 'completed')
  assert.equal(poll?.downloadTriggered, true)
  assert.equal(driver.prepareDownloadDir(MAC_ACC, '/tmp/dl'), join('/tmp/fake-home', 'Downloads'))
})

test('Windows ensureWindowsIsolatedDownloadPrefs configures silent isolated downloads without clobbering existing prefs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-win-prefs-'))
  try {
    const profileDir = join(root, 'profile-1')
    const dlDir = join(root, 'incoming', 'gapp_win1')
    mkdirSync(join(profileDir, 'Default'), { recursive: true })
    writeFileSync(join(profileDir, 'Default', 'Preferences'), JSON.stringify({ profile: { name: 'Account 1' } }), 'utf8')

    const configured = ensureWindowsIsolatedDownloadPrefs(profileDir, dlDir)
    assert.equal(configured, dlDir)
    const saved = JSON.parse(readFileSync(join(profileDir, 'Default', 'Preferences'), 'utf8')) as {
      profile?: { name?: string }
      download?: { default_directory?: string; prompt_for_download?: boolean }
      savefile?: { default_directory?: string }
    }
    assert.equal(saved.profile?.name, 'Account 1')
    assert.equal(saved.download?.default_directory, dlDir)
    assert.equal(saved.download?.prompt_for_download, false)
    assert.equal(saved.savefile?.default_directory, dlDir)

    const ps = buildWindowsChatMediaDispatchPs({ promptText: 'Lo-fi track', chatTool: 'music', profileDir })
    assert.match(ps, /Create music\|Lyria/)
    const pollPs = buildWindowsChatMediaPollPs({ chatTool: 'video', profileDir, triggerDownload: true })
    assert.match(pollPs, /Download video\|Save video/)
    assert.equal(parseWindowsChatMediaPoll('{"phase":"quota_reached","isGenerating":false,"quotaMessage":"video limit"}')?.phase, 'quota_reached')

    const winAcc: GeminiAppAccount = {
      id: 'gapp_win1',
      alias: 'Win 1',
      enabled: true,
      driverKind: 'local-windows',
      profileDir,
      totalTasks: 0,
      successfulTasks: 0,
      failedTasks: 0,
      createdAt: 1,
    }
    const winDriver = new WindowsGeminiDriver({
      platform: 'win32',
      exePath: 'C:\\Gemini\\Gemini.exe',
      fileExists: () => true,
      runCommand: async () => ({ stdout: '{"ok":true,"phase":"completed","isGenerating":false,"hasDownloadButton":true}', stderr: '', exitCode: 0 }),
    })
    assert.equal(winDriver.prepareDownloadDir(winAcc, join(root, 'incoming')), dlDir)
    await winDriver.dispatchTask({ spec: buildHandoffJobSpec('/tmp/ws', 'job-2'), account: winAcc, promptText: 'Sunset', appMode: 'chat', chatTool: 'video' })
    const polled = await winDriver.pollChatMediaTurn({ account: winAcc, chatTool: 'video', prevRespCount: 0 })
    assert.equal(polled?.phase, 'completed')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('RemoteGeminiWorkerDriver forwards appMode/chatTool and polls /chat-media/poll', async () => {
  const bodies: Array<{ url: string; body: Record<string, unknown> }> = []
  const remote = new RemoteGeminiWorkerDriver({
    defaultEndpoint: 'http://127.0.0.1:9911',
    fetchImpl: async (url, init) => {
      bodies.push({ url, body: init?.body ? JSON.parse(init.body) as Record<string, unknown> : {} })
      return {
        ok: true,
        status: 200,
        json: async () => (url.endsWith('/dispatch') ? { jobId: 'r-1', startedAt: 1 } : { phase: 'completed', isGenerating: false, responseText: 'Report body' }),
        text: async () => '',
      }
    },
  })
  const acc: GeminiAppAccount = {
    id: 'gapp_rem',
    alias: 'Remote Win',
    enabled: true,
    driverKind: 'remote-worker',
    workerEndpoint: 'http://127.0.0.1:9911',
    totalTasks: 0,
    successfulTasks: 0,
    failedTasks: 0,
    createdAt: 1,
  }
  await remote.dispatchTask({
    spec: buildHandoffJobSpec('/tmp/ws', 'r-1'),
    account: acc,
    promptText: 'Research topic',
    appMode: 'chat',
    chatTool: 'deep_research',
  })
  assert.equal(bodies[0]!.body.appMode, 'chat')
  assert.equal(bodies[0]!.body.chatTool, 'deep_research')
  const polled = await remote.pollChatMediaTurn({ account: acc, chatTool: 'deep_research', prevRespCount: 0, autoConfirmResearch: true })
  assert.equal(polled?.phase, 'completed')
  assert.equal(polled?.responseText, 'Report body')
})
