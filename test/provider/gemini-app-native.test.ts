import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DEFAULT_GEMINI_APP_CONFIG } from '../../src/common/gemini-app-types.ts'
import {
  attachArchivePointer,
  buildHybridNativePrompt,
  buildNativeGeminiPrompt,
  canReuseSessionThread,
  computeFirstUserHint,
  computeMessageSurfaceChars,
} from '../../src/common/gemini-app-session-prompt.ts'
import { targetModelPickerHint } from '../../src/common/gemini-app-models.ts'
import { GeminiAppSessionThreadStore } from '../../src/runtime/gemini-app/session-threads-store.ts'
import { GeminiAppPool } from '../../src/domain/gemini-app/pool.ts'
import { GeminiAppSlotCoordinator } from '../../src/domain/gemini-app/slot.ts'
import { GeminiTaskAdapter } from '../../src/provider/gemini-app/adapter.ts'
import {
  GeminiDriverRegistry,
  type DispatchTaskRequest,
  type GeminiDesktopDriver,
  type NativeTurnSnapshot,
} from '../../src/runtime/gemini-app/driver.ts'
import { WindowsGeminiDriver } from '../../src/runtime/gemini-app/driver-windows.ts'
import { buildWindowsLaunchPs } from '../../src/runtime/gemini-app/windows-account-probe.ts'
import { CS_BG_DESKTOP_SOURCE } from '../../src/runtime/gemini-app/windows-desktop-ps.ts'
import { streamNativeGeminiTurn } from '../../src/provider/gemini-app/native-stream.ts'
import { buildHandoffJobSpec } from '../../src/domain/gemini-app/handoff-contract.ts'

function okResult(stdout: string) {
  return { stdout, stderr: '', exitCode: 0 }
}

function decodePsCommand(args: readonly string[]): string {
  const idx = args.indexOf('-EncodedCommand')
  if (idx < 0 || typeof args[idx + 1] !== 'string') return ''
  return Buffer.from(args[idx + 1]!, 'base64').toString('utf16le')
}

test('buildNativeGeminiPrompt keeps single turn & follow-ups clean, omits system prompts, and truncates long history', () => {
  const single = buildNativeGeminiPrompt(
    [
      { role: 'system', content: 'Huge harness system prompt should be omitted' },
      { role: 'user', content: '帮我查一下 bug' },
    ],
    { isFollowUp: false },
  )
  assert.equal(single, '帮我查一下 bug')

  const followUp = buildNativeGeminiPrompt(
    [
      { role: 'system', content: 'Huge harness system prompt' },
      { role: 'user', content: '第一轮问题' },
      { role: 'assistant', content: '第一轮回答' },
      { role: 'user', content: '第二轮追问' },
    ],
    { isFollowUp: true },
  )
  assert.equal(followUp, '第二轮追问', 'same-account follow-up sends ONLY current user message')

  const switchAcct = buildNativeGeminiPrompt(
    [
      { role: 'system', content: 'Huge harness system prompt' },
      { role: 'user', content: '第一轮问题' },
      { role: 'assistant', content: '第一轮回答' },
      { role: 'user', content: '第二轮追问' },
    ],
    { isFollowUp: false },
  )
  assert.ok(!switchAcct.includes('Huge harness system prompt'), 'never dumps system prompt into Gemini App')
  assert.ok(switchAcct.includes('用户：第一轮问题'))
  assert.ok(switchAcct.includes('助手：第一轮回答'))
  assert.ok(switchAcct.includes('【当前用户消息】\n第二轮追问'))

  const truncated = buildNativeGeminiPrompt(
    [
      { role: 'user', content: `OLD-${'A'.repeat(2_000)}` },
      { role: 'assistant', content: `MID-${'B'.repeat(2_000)}` },
      { role: 'user', content: '最新请求保持完整' },
    ],
    { isFollowUp: false, maxChars: 900, maxTurnChars: 600 },
  )
  assert.ok(truncated.length <= 920)
  assert.ok(truncated.includes('归档'))
  assert.ok(truncated.includes('最新请求保持完整'))
})

test('canReuseSessionThread enforces same account and growing message count', () => {
  const prev = { accountId: 'a1', threadTitle: 'Debug Task', syncedMessageCount: 1, updatedAt: 100 }
  assert.equal(canReuseSessionThread(prev, 'a1', 3), true)
  assert.equal(canReuseSessionThread(prev, 'a2', 3), false, 'switching accounts must inject full history')
  assert.equal(canReuseSessionThread(prev, 'a1', 1), false, 'retrying/rewinding must not reuse stale turn')
  assert.equal(canReuseSessionThread(undefined, 'a1', 3), false)
})

test('buildHybridNativePrompt splits overflow cleanly at turn boundaries and attaches archive pointer', () => {
  const msgs = [
    { role: 'user', content: `FIRST_USER ${'X'.repeat(500)}` },
    { role: 'assistant', content: `FIRST_ASST ${'Y'.repeat(500)}` },
    { role: 'user', content: 'RECENT_Q' },
    { role: 'assistant', content: 'RECENT_A' },
    { role: 'user', content: 'CURRENT_TASK' },
  ]
  const hybrid = buildHybridNativePrompt(msgs, { isFollowUp: false, maxChars: 650, maxTurnChars: 400 })
  assert.ok(hybrid.archivedTurnCount >= 1, 'older turns moved into archive')
  assert.ok(hybrid.archiveMarkdown?.includes('FIRST_USER'), 'archive preserves full older turn verbatim')
  assert.ok(hybrid.inlinePrompt.includes('RECENT_A'), 'newest turns stay inline verbatim')
  assert.ok(hybrid.inlinePrompt.includes('CURRENT_TASK'), 'current user turn stays intact inline')
  const withPtr = attachArchivePointer(hybrid.inlinePrompt, 'C:\\Users\\a\\.dsh\\agy-link\\context-transfer\\x.md')
  assert.ok(withPtr.includes('C:/Users/a/.dsh/agy-link/context-transfer/x.md'))

  const interrupted = buildNativeGeminiPrompt(msgs, { isFollowUp: true, previousInterrupted: true })
  assert.ok(interrupted.includes('上一轮已中断'))
  assert.ok(interrupted.includes('CURRENT_TASK'))
})

test('dual watermarks detect in-place compaction and GeminiAppSessionThreadStore persists across restarts', () => {
  const prev = {
    accountId: 'a1',
    threadTitle: 'Agency Link Project Execution',
    firstUserHint: '查一下超时',
    syncedMessageCount: 3,
    lastSurfaceChars: 1200,
    interrupted: true,
    updatedAt: 1000,
  }
  assert.equal(canReuseSessionThread(prev, 'a1', 5, 1300), true)
  assert.equal(canReuseSessionThread(prev, 'a1', 5, 900), false, 'shrinking surface chars means compaction/edit')
  assert.equal(canReuseSessionThread(prev, 'a2', 5, 1300), false, 'account switch invalidates thread reuse')
  assert.equal(computeFirstUserHint([{ role: 'system', content: 'sys' }, { role: 'user', content: '  第一句   测试 ' }]), '第一句 测试')
  assert.ok(computeMessageSurfaceChars([{ role: 'system', content: 'ignored' }, { role: 'user', content: 'abcd' }]) === 4)
  assert.equal(targetModelPickerHint('gemini-helium'), 'Helium')
  assert.equal(targetModelPickerHint('gemini-4-neon'), 'Neon')
  assert.equal(targetModelPickerHint('gemini-4-carbon'), 'Carbon')

  const dir = mkdtempSync(join(tmpdir(), 'gemini-thread-store-'))
  try {
    const store = new GeminiAppSessionThreadStore(dir)
    const map = new Map([['sess-a', prev]])
    store.save(map, 2000)
    const reloaded = new GeminiAppSessionThreadStore(dir).load(2000)
    assert.deepEqual(reloaded.get('sess-a'), prev)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('GeminiTaskAdapter native mode streams reasoning+steps+text, reuses same thread, injects history on switch, retries THREAD_NOT_FOUND, and leaves zero handoff files', async () => {
  const workdir = mkdtempSync(join(tmpdir(), 'gemini-native-adapter-'))
  try {
    const pool = new GeminiAppPool(undefined, 60_000)
    pool.addAccount({ id: 'a1', alias: 'Main', driverKind: 'local-windows', now: 1000 })
    pool.addAccount({ id: 'a2', alias: 'Backup', driverKind: 'local-windows', now: 1000 })

    const dispatches: DispatchTaskRequest[] = []
    let ensureRunningCompletedBeforeLock = false
    let pollIdx = 0
    const pollQueue: Array<NativeTurnSnapshot | null> = [
      {
        phase: 'running',
        hasNewResponse: true,
        isGenerating: true,
        respCount: 1,
        respId: 'r_1',
        thinkingSummary: '正在分析派发超时原因',
        thinkingDone: false,
        thinkingSteps: ['Reading adapter.ts', 'Reading driver-windows.ts'],
        responseText: '',
        threadTitle: 'Project Audit',
      },
      {
        phase: 'completed',
        hasNewResponse: true,
        isGenerating: false,
        respCount: 1,
        respId: 'r_1',
        hasActionBar: true,
        thinkingSummary: '已完成排查',
        thinkingDone: true,
        thinkingSteps: ['Reading adapter.ts', 'Reading driver-windows.ts', 'Drafting final answer'],
        responseText: '根因已定位。',
        threadTitle: 'Project Audit',
      },
    ]

    let failMissingThreadOnce = false
    const slot = new GeminiAppSlotCoordinator({ onSwitchAccount: async () => undefined })
    const origWithLock = slot.withDispatchLock.bind(slot)
    slot.withDispatchLock = async (fn, opts) => {
      ensureRunningCompletedBeforeLock = true
      return origWithLock(fn, opts)
    }

    const drivers = new GeminiDriverRegistry()
    const mockDriver: GeminiDesktopDriver = {
      kind: 'local-windows',
      probeCapabilities: async () => ({
        platform: 'win32', driverKind: 'local-windows', taskMode: true, connectedFolders: true,
        backgroundDelivery: true, multiAccountMode: 'multi-profile', maxConcurrentTasks: 15, supportsDynamicProxy: true,
      }),
      ensureRunning: async () => {
        assert.equal(ensureRunningCompletedBeforeLock, false, 'ensureRunning executes outside dispatchLock')
      },
      getCurrentAccount: async () => null,
      switchAccount: async () => undefined,
      dispatchTask: async (req) => {
        dispatches.push(req)
        if (failMissingThreadOnce && req.isFollowUp) {
          failMissingThreadOnce = false
          throw new Error('THREAD_NOT_FOUND: thread missing')
        }
        return {
          jobId: req.spec.jobId,
          startedAt: Date.now(),
          beforeRespCount: req.isFollowUp ? 1 : 0,
          beforeRespId: req.isFollowUp ? 'r_1' : '',
          ...(req.threadTitle ? { threadTitle: req.threadTitle } : {}),
        }
      },
      pollNativeTurn: async () => {
        const next = pollQueue[Math.min(pollIdx, pollQueue.length - 1)] ?? null
        pollIdx += 1
        return next
      },
    }
    drivers.register('local-windows', () => mockDriver)

    const adapter = new GeminiTaskAdapter({
      pool,
      slot,
      drivers,
      getConfig: () => ({ ...DEFAULT_GEMINI_APP_CONFIG, enabled: true, taskIdleTimeoutMs: 5_000 }),
      resolveWorkdir: () => workdir,
    })

    // Turn 1 on a1: new thread, verbatim user prompt, streams reasoning + text
    const chunks1: Array<Record<string, unknown>> = []
    for await (const c of adapter.streamAccount('a1', {
      model: 'gemini-4-helium',
      sessionId: 'sess-1',
      system: 'Do not leak system prompt',
      messages: [{ role: 'user', content: '查一下超时' }],
    } as never)) {
      chunks1.push(c as unknown as Record<string, unknown>)
    }

    assert.equal(dispatches[0]?.nativeMode, true)
    assert.equal(dispatches[0]?.isFollowUp, false)
    assert.equal(dispatches[0]?.promptText, '查一下超时')
    assert.equal(existsSync(join(workdir, '.gemini-handoff')), false, 'native mode writes zero handoff files')
    const reasoningDeltas = chunks1.filter((c) => c.type === 'reasoning-delta').map((c) => String(c.text)).join('')
    assert.ok(reasoningDeltas.includes('正在分析派发超时原因'))
    assert.ok(reasoningDeltas.includes('Reading adapter.ts'))
    assert.ok(reasoningDeltas.includes('Drafting final answer'))
    const textDeltas = chunks1.filter((c) => c.type === 'text-delta').map((c) => String(c.text)).join('')
    assert.equal(textDeltas, '根因已定位。')
    assert.deepEqual(
      chunks1.map((c) => c.type).filter((t) => t === 'block-start' || t === 'block-end' || t === 'finish'),
      ['block-start', 'block-end', 'block-start', 'block-end', 'finish'],
    )

    // Turn 2 on SAME account a1: reuses thread, sends ONLY current user message
    pollIdx = 1
    ensureRunningCompletedBeforeLock = false
    for await (const _c of adapter.streamAccount('a1', {
      model: 'gemini-4-helium',
      sessionId: 'sess-1',
      messages: [
        { role: 'user', content: '查一下超时' },
        { role: 'assistant', content: '根因已定位。' },
        { role: 'user', content: '接着修它' },
      ],
    } as never)) { /* drain */ }
    assert.equal(dispatches[1]?.isFollowUp, true)
    assert.equal(dispatches[1]?.threadTitle, 'Project Audit')
    assert.equal(dispatches[1]?.promptText, '接着修它')

    // Turn 3 switches to DIFFERENT account a2: injects full history into a new chat
    pollIdx = 1
    ensureRunningCompletedBeforeLock = false
    for await (const _c of adapter.streamAccount('a2', {
      model: 'gemini-4-helium',
      sessionId: 'sess-1',
      messages: [
        { role: 'user', content: '查一下超时' },
        { role: 'assistant', content: '根因已定位。' },
        { role: 'user', content: '接着修它' },
        { role: 'assistant', content: '已修复。' },
        { role: 'user', content: '帮我写测试' },
      ],
    } as never)) { /* drain */ }
    assert.equal(dispatches[2]?.isFollowUp, false)
    assert.ok(dispatches[2]!.promptText.includes('查一下超时'))
    assert.ok(dispatches[2]!.promptText.includes('帮我写测试'))

    // Turn 4 on a2 when thread was deleted in Gemini App: retries transparently with full history
    failMissingThreadOnce = true
    pollIdx = 1
    ensureRunningCompletedBeforeLock = false
    for await (const _c of adapter.streamAccount('a2', {
      model: 'gemini-4-helium',
      sessionId: 'sess-1',
      messages: [
        { role: 'user', content: '查一下超时' },
        { role: 'assistant', content: '根因已定位。' },
        { role: 'user', content: '接着修它' },
        { role: 'assistant', content: '已修复。' },
        { role: 'user', content: '帮我写测试' },
        { role: 'assistant', content: '测试好了。' },
        { role: 'user', content: '最后跑门禁' },
      ],
    } as never)) { /* drain */ }
    assert.equal(dispatches[3]?.isFollowUp, true)
    assert.equal(dispatches[4]?.isFollowUp, false, 'falls back to fresh chat after THREAD_NOT_FOUND')
    assert.ok(dispatches[4]!.promptText.includes('最后跑门禁'))
    assert.ok(dispatches[4]!.promptText.includes('查一下超时'))
  } finally {
    rmSync(workdir, { recursive: true, force: true })
  }
})

test('WindowsGeminiDriver nativeMode dispatches verbatim prompt, reuses threadTitle, and parses pollNativeTurn JSON', async () => {
  const scripts: string[] = []
  const driver = new WindowsGeminiDriver({
    platform: 'win32',
    exePath: 'C:\\Gemini\\Gemini.exe',
    fileExists: () => true,
    runCommand: async (_cmd, args) => {
      const s = decodePsCommand(args)
      scripts.push(s)
      if (s.includes('::ReadUsageJson')) {
        return okResult(JSON.stringify({
          ok: true,
          tier: 'PRO',
          currentPercent: 10,
          currentResetText: 'Resets at 7:57 PM',
          weeklyPercent: 3,
          weeklyResetText: 'Resets Dec 22 at 10:57 AM',
        }))
      }
      if (s.includes('::ReadTurnJson')) {
        return okResult(JSON.stringify({
          phase: 'completed',
          hasNewResponse: true,
          isGenerating: false,
          respCount: 2,
          respId: 'model-response-message-contentr_abc',
          hasActionBar: true,
          thinkingDone: true,
          thinkingSummary: '排查完成',
          thinkingSteps: ['Reading foo.ts', 'Writing summary'],
          responseText: '一切正常。',
          threadTitle: 'Project Audit',
        }))
      }
      return okResult(JSON.stringify({
        ok: true,
        reusedThread: true,
        beforeUserCount: 1,
        beforeRespCount: 1,
        beforeRespId: 'model-response-message-contentr_0',
        threadTitle: 'Project Audit',
      }))
    },
  })

  const spec = buildHandoffJobSpec('D:/repo', 'job_native_1')
  const receipt = await driver.dispatchTask({
    spec,
    account: { id: 'a1', alias: 'Main', enabled: true, driverKind: 'local-windows', totalTasks: 0, successfulTasks: 0, failedTasks: 0, createdAt: 1 },
    promptText: '只发我的原生追问',
    modelHint: 'gemini-4-neon',
    nativeMode: true,
    isFollowUp: true,
    threadTitle: 'Project Audit',
    firstUserHint: '第一轮问题',
  })
  assert.equal(receipt.reusedThread, true)
  assert.equal(receipt.beforeRespCount, 1)
  assert.equal(receipt.threadTitle, 'Project Audit')
  assert.ok(scripts[0]!.includes('DispatchJsonEx'))
  assert.ok(scripts[0]!.includes('$false, $false, $true, $title, $fhint, $tmodel'), 'follow-up passes title, firstUserHint, and targetModel')
  const b64s = [...scripts[0]!.matchAll(/FromBase64String\('([^']+)'\)/g)]
  assert.equal(Buffer.from(b64s[0]![1]!, 'base64').toString('utf8'), '只发我的原生追问')
  assert.equal(Buffer.from(b64s[2]![1]!, 'base64').toString('utf8'), 'Project Audit')
  assert.equal(Buffer.from(b64s[3]![1]!, 'base64').toString('utf8'), '第一轮问题')
  assert.equal(Buffer.from(b64s[4]![1]!, 'base64').toString('utf8'), 'Neon')

  const usage = await driver.readUsageLimits({ id: 'a1', alias: 'Main', enabled: true, driverKind: 'local-windows', totalTasks: 0, successfulTasks: 0, failedTasks: 0, createdAt: 1 })
  assert.equal(usage?.tier, 'PRO')
  assert.equal(usage?.currentPercent, 10)
  assert.equal(usage?.weeklyPercent, 3)

  const snap = await driver.pollNativeTurn({
    account: { id: 'a1', alias: 'Main', enabled: true, driverKind: 'local-windows', totalTasks: 0, successfulTasks: 0, failedTasks: 0, createdAt: 1 },
    workdir: 'D:/repo',
    prevRespCount: 1,
    prevRespId: 'model-response-message-contentr_0',
    expandThinking: true,
  })
  assert.equal(snap?.phase, 'completed')
  assert.equal(snap?.thinkingSummary, '排查完成')
  assert.deepEqual(snap?.thinkingSteps, ['Reading foo.ts', 'Writing summary'])
  assert.equal(snap?.responseText, '一切正常。')
})

test('CS_BG_DESKTOP_SOURCE enforces universal auto-approval, proper regex escapes, and compiles cleanly on Windows', () => {
  assert.ok(CS_BG_DESKTOP_SOURCE.includes('TryApprovePendingAuth'))
  assert.ok(CS_BG_DESKTOP_SOURCE.includes('ScrollItemPattern'))
  for (const token of ['Block', 'Skip', 'Run', 'Continue', 'Confirm']) {
    assert.ok(CS_BG_DESKTOP_SOURCE.includes(token), `expected auto-approval token: ${token}`)
  }
  assert.equal(CS_BG_DESKTOP_SOURCE.includes('\bHelium'), false, 'must not contain raw ASCII backspace in regex literal')
  assert.ok(CS_BG_DESKTOP_SOURCE.includes('\\\\bHelium\\\\b'))
  assert.ok(CS_BG_DESKTOP_SOURCE.includes('\\\\bNeon\\\\b'))
  assert.ok(CS_BG_DESKTOP_SOURCE.includes('\\\\bCarbon\\\\b'))
  assert.equal(CS_BG_DESKTOP_SOURCE.includes('"\\s+"'), false, 'must not contain single-escaped C# \\s+ string literal')

  if (process.platform === 'win32') {
    const b64 = Buffer.from(CS_BG_DESKTOP_SOURCE, 'utf8').toString('base64')
    const ps = [
      '$src = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()))',
      '$p = New-Object Microsoft.CSharp.CSharpCodeProvider',
      '$cp = New-Object System.CodeDom.Compiler.CompilerParameters',
      '$cp.GenerateInMemory = $true',
      "$cp.ReferencedAssemblies.Add('System.dll') | Out-Null",
      "$cp.ReferencedAssemblies.Add('System.Core.dll') | Out-Null",
      "$cp.ReferencedAssemblies.Add('C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\WPF\\UIAutomationClient.dll') | Out-Null",
      "$cp.ReferencedAssemblies.Add('C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\WPF\\UIAutomationTypes.dll') | Out-Null",
      '$res = $p.CompileAssemblyFromSource($cp, $src)',
      'if ($res.Errors.HasErrors) { foreach ($e in $res.Errors) { Write-Output ("ERR L" + $e.Line + " " + $e.ErrorNumber + ": " + $e.ErrorText) }; exit 1 }',
      "Write-Output 'COMPILE_OK'",
    ].join('\n')
    const enc = Buffer.from(ps, 'utf16le').toString('base64')
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc], {
      input: b64,
      encoding: 'utf8',
    })
    assert.equal(r.status, 0, `C# compile failed:\n${r.stdout}\n${r.stderr}`)
    assert.ok(r.stdout.includes('COMPILE_OK'), `unexpected compile output: ${r.stdout}`)
  }
})

test('buildWindowsLaunchPs waits for composer readiness after window creation in silent background mode', () => {
  const script = buildWindowsLaunchPs({
    exePath: 'C:\\Gemini\\Gemini.exe',
    backgroundDesktop: true,
  })
  assert.ok(script.includes('if ($wantBg -and $null -ne $probe -and $probe.hasWindow -and (-not $probe.hasComposer))'))
  assert.ok(script.includes('if ($probe.hasComposer) { break }'))
})

test('streamNativeGeminiTurn emits descriptive chained autoAllowed messages cleanly', async () => {
  const snaps: NativeTurnSnapshot[] = [
    {
      phase: 'running',
      hasNewResponse: false,
      isGenerating: true,
      autoAllowed: true,
      message: '已自动允许：Allow (Connect Folders)',
    },
    {
      phase: 'running',
      hasNewResponse: false,
      isGenerating: true,
      autoAllowed: true,
      message: '已自动允许：Run (confirm command)',
    },
    {
      phase: 'completed',
      hasNewResponse: true,
      isGenerating: false,
      respCount: 1,
      respId: 'r_1',
      hasActionBar: true,
      responseText: '完成。',
      threadTitle: 'Auto Allow Test',
    },
  ]
  let idx = 0
  const mockDriver: GeminiDesktopDriver = {
    kind: 'local-windows',
    probeCapabilities: async () => ({
      platform: 'win32', driverKind: 'local-windows', taskMode: true, connectedFolders: true,
      backgroundDelivery: true, multiAccountMode: 'multi-profile', maxConcurrentTasks: 15, supportsDynamicProxy: true,
    }),
    ensureRunning: async () => undefined,
    getCurrentAccount: async () => null,
    switchAccount: async () => undefined,
    dispatchTask: async (req) => ({ jobId: req.spec.jobId, startedAt: Date.now() }),
    pollNativeTurn: async () => snaps[Math.min(idx++, snaps.length - 1)]!,
  }
  const reasoning: string[] = []
  const text: string[] = []
  for await (const chunk of streamNativeGeminiTurn({
    driver: mockDriver,
    account: { id: 'a1', alias: 'Main', enabled: true, driverKind: 'local-windows', totalTasks: 0, successfulTasks: 0, failedTasks: 0, createdAt: 1 },
    workdir: 'D:/repo',
    receipt: { jobId: 'j1', startedAt: Date.now(), beforeRespCount: 0 },
    signal: undefined,
    idleTimeoutMs: 10_000,
    pollIntervalMs: 250,
  })) {
    if (chunk.type === 'reasoning-delta') reasoning.push(chunk.text)
    if (chunk.type === 'text-delta') text.push(chunk.text)
  }
  assert.deepEqual(reasoning, [
    '已自动允许：Allow (Connect Folders)\n',
    '已自动允许：Run (confirm command)\n',
  ])
  assert.equal(text.join(''), '完成。')
})
