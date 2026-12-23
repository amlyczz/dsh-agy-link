// Unit tests for MacOsGeminiDriver, WindowsGeminiDriver, and RemoteGeminiWorkerDriver
// using injected command runners and fetch implementations (100% deterministic, cross-platform).

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { GeminiAppAccount } from '../../../src/common/gemini-app-types.ts'
import { buildHandoffJobSpec } from '../../../src/domain/gemini-app/handoff-contract.ts'
import { MacOsGeminiDriver, type ExecCommandResult } from '../../../src/runtime/gemini-app/driver-macos.ts'
import { WindowsGeminiDriver } from '../../../src/runtime/gemini-app/driver-windows.ts'
import { RemoteGeminiWorkerDriver, type FetchLike } from '../../../src/runtime/gemini-app/driver-remote.ts'

function okResult(stdout = ''): ExecCommandResult {
  return { stdout, stderr: '', exitCode: 0 }
}

function makeAccount(overrides: Partial<GeminiAppAccount> = {}): GeminiAppAccount {
  return {
    id: 'acc_1',
    alias: 'Main',
    driverKind: 'local-macos',
    enabled: true,
    createdAt: 1,
    totalTasks: 0,
    successfulTasks: 0,
    failedTasks: 0,
    email: 'alice@example.com',
    ...overrides,
  }
}

describe('MacOsGeminiDriver', () => {
  it('probes live Gemini.app capabilities, version, model, folder, and local account hint via native osascript', async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'gemini-mac-home-'))
    try {
      const logsDir = join(fakeHome, 'Library', 'Caches', 'com.google.GeminiMacOS', 'Logs')
      mkdirSync(logsDir, { recursive: true })
      writeFileSync(
        join(logsDir, 'diagnostic20261218-1000.log'),
        'Loaded account config file active_user=user1, email: [REDACTED:string:q***19]\n',
        'utf8',
      )
      const driver = new MacOsGeminiDriver({
        platform: 'darwin',
        appPath: '/Applications/Gemini.app',
        homeDir: fakeHome,
        fileExists: (p) => p === '/Applications/Gemini.app',
        runCommand: async (cmd) => {
          if (cmd === 'defaults') return okResult('1.156.8.1774')
          return okResult(JSON.stringify({
            running: true,
            accessibilityGranted: true,
            hasComposer: true,
            windowTitle: 'Gemini - Demo',
            activeModel: 'Neon',
            connectedFolder: 'dsh-agy-link',
          }))
        },
      })
      const caps = await driver.probeCapabilities()
      assert.equal(caps.taskMode, true)
      assert.equal(caps.connectedFolders, true)
      assert.equal(caps.backgroundDelivery, true)
      assert.equal(caps.appVersion, '1.156.8.1774')
      assert.equal(caps.appRunning, true)
      assert.equal(caps.accessibilityGranted, true)
      assert.equal(caps.activeModel, 'Neon')
      assert.equal(caps.connectedFolder, 'dsh-agy-link')
      assert.equal(caps.detectedAccountHint, 'user1 (q***19)')
      assert.equal(caps.multiAccountMode, 'single')
      assert.equal(caps.maxConcurrentTasks, 15)
    } finally {
      rmSync(fakeHome, { recursive: true, force: true })
    }
  })

  it('degrades capabilities cleanly when Gemini.app is missing or Accessibility is denied', async () => {
    const missing = new MacOsGeminiDriver({
      platform: 'linux',
      fileExists: () => false,
      runCommand: async () => okResult(''),
    })
    const capsMissing = await missing.probeCapabilities()
    assert.equal(capsMissing.taskMode, false)
    assert.equal(capsMissing.connectedFolders, false)
    assert.ok(capsMissing.diagnosticError)

    const denied = new MacOsGeminiDriver({
      platform: 'darwin',
      appPath: '/Applications/Gemini.app',
      fileExists: (p) => p === '/Applications/Gemini.app',
      runCommand: async (cmd) => {
        if (cmd === 'defaults') return okResult('1.156.8.1774')
        return okResult(JSON.stringify({ running: true, accessibilityGranted: false, hasComposer: false }))
      },
    })
    const capsDenied = await denied.probeCapabilities()
    assert.equal(capsDenied.taskMode, false)
    assert.equal(capsDenied.accessibilityGranted, false)
    assert.match(capsDenied.diagnosticError ?? '', /PERMISSION_DENIED/)
  })

  it('validates signed-in account and dispatches task via osascript JXA', async () => {
    const calls: Array<{ cmd: string; args: readonly string[] }> = []
    const driver = new MacOsGeminiDriver({
      platform: 'darwin',
      fileExists: () => true,
      runCommand: async (cmd, args) => {
        calls.push({ cmd, args })
        const script = args[3] ?? ''
        if (script.includes('hasComposer')) {
          return okResult('Signed in as alice@example.com')
        }
        return okResult(JSON.stringify({ ok: true }))
      },
    })
    await driver.switchAccount(makeAccount({ email: 'alice@example.com' }))
    await assert.rejects(
      () => driver.switchAccount(makeAccount({ email: 'bob@example.com' })),
      /AUTH_REQUIRED/,
    )

    const spec = buildHandoffJobSpec('/tmp/demo-repo', 'job_mac_1')
    const receipt = await driver.dispatchTask({
      spec,
      account: makeAccount({ email: 'alice@example.com' }),
      promptText: 'Refactor auth',
      modelHint: 'gemini-4-hydrogen',
    })
    assert.equal(receipt.jobId, 'job_mac_1')
    const dispatchCall = calls[calls.length - 1]!
    assert.equal(dispatchCall.cmd, 'osascript')
    assert.ok(dispatchCall.args.some((a) => a.includes(spec.promptFile)))
    assert.ok(dispatchCall.args.some((a) => a.includes(spec.resultFile)))
    assert.ok(dispatchCall.args.some((a) => a.includes('ta = ensureTaskMode(right, ta);')), 'enters Task mode before typing the handoff prompt')
  })
})

function decodePsCommand(args: readonly string[]): string {
  const idx = args.indexOf('-EncodedCommand')
  if (idx < 0 || !args[idx + 1]) return ''
  return Buffer.from(args[idx + 1]!, 'base64').toString('utf16le')
}

describe('WindowsGeminiDriver', () => {
  it('auto-detects Task Mode, version, email, and Chat Mode fallback via PowerShell UIA probe', async () => {
    const fakeDir = mkdtempSync(join(tmpdir(), 'gemini-win-install-'))
    try {
      const appDir = join(fakeDir, 'app-1.28.1')
      mkdirSync(appDir, { recursive: true })
      writeFileSync(join(appDir, 'GEMINI_BUILD_INFO.txt'), 'channel=prod\nversion=1.28.1\narch=x64\n', 'utf8')

      const taskCapable = new WindowsGeminiDriver({
        platform: 'win32',
        exePath: join(fakeDir, 'Gemini.exe'),
        installDir: fakeDir,
        fileExists: () => true,
        runCommand: async () => okResult(JSON.stringify({
          running: true,
          hasComposer: true,
          hasTaskMode: true,
          activeModel: 'Neon',
          email: 'win@example.com',
        })),
      })
      const caps1 = await taskCapable.probeCapabilities()
      assert.equal(caps1.taskMode, true)
      assert.equal(caps1.connectedFolders, true)
      assert.equal(caps1.appVersion, '1.28.1')
      assert.equal(caps1.activeModel, 'Neon')
      assert.equal(caps1.detectedAccountHint, 'win@example.com')
      assert.equal(caps1.multiAccountMode, 'multi-profile')
      assert.equal(caps1.maxConcurrentTasks, 15)
      assert.deepEqual(await taskCapable.getCurrentAccount(), { email: 'win@example.com' })

      const chatFallback = new WindowsGeminiDriver({
        platform: 'win32',
        exePath: join(fakeDir, 'Gemini.exe'),
        fileExists: () => true,
        runCommand: async () => okResult(JSON.stringify({
          running: true,
          hasComposer: true,
          hasTaskMode: false,
        })),
      })
      const caps2 = await chatFallback.probeCapabilities()
      assert.equal(caps2.taskMode, false)
      assert.equal(caps2.connectedFolders, false)
      assert.equal(caps2.maxConcurrentTasks, 4)

      const missingExe = new WindowsGeminiDriver({
        platform: 'win32',
        exePath: join(fakeDir, 'Missing.exe'),
        fileExists: () => false,
        runCommand: async () => okResult(''),
      })
      const caps3 = await missingExe.probeCapabilities()
      assert.equal(caps3.taskMode, false)
      assert.ok(caps3.diagnosticError?.includes('Missing.exe'))
    } finally {
      rmSync(fakeDir, { recursive: true, force: true })
    }
  })

  it('launches isolated --user-data-dir via PowerShell (never blocked --proxy-server) and targets profileDir', async () => {
    const fakeDir = mkdtempSync(join(tmpdir(), 'win-gemini-multi-'))
    try {
      const appDir = join(fakeDir, 'app-1.28.1')
      mkdirSync(appDir, { recursive: true })
      const versionedExe = join(appDir, 'Gemini.exe')
      writeFileSync(versionedExe, '', 'utf8')

      const scripts: string[] = []
      let probeCount = 0
      const driver = new WindowsGeminiDriver({
        platform: 'win32',
        exePath: join(fakeDir, 'Gemini.exe'),
        installDir: fakeDir,
        fileExists: (p) => p === join(fakeDir, 'Gemini.exe') || p === fakeDir || p === versionedExe || p === 'C:\\Profiles\\acc1',
        runCommand: async (_cmd, args) => {
          const encoded = args[args.length - 1] ?? ''
          const script = Buffer.from(encoded, 'base64').toString('utf16le')
          scripts.push(script)
          if (script.includes('Start-Process')) return okResult('{"ok":true,"pid":4242}')
          probeCount++
          if (probeCount === 1) return okResult(JSON.stringify({ running: false, hasComposer: false, hasTaskMode: false }))
          return okResult(JSON.stringify({ running: true, hasComposer: true, hasTaskMode: true, email: 'acc1@example.com' }))
        },
      })
      await driver.switchAccount(
        makeAccount({
          driverKind: 'local-windows',
          email: 'acc1@example.com',
          profileDir: 'C:\\Profiles\\acc1',
          proxyUrl: 'http://proxy-a.local:7890',
        }),
      )
      const launchScript = scripts.find((s) => s.includes('Start-Process')) ?? ''
      assert.ok(launchScript.includes(versionedExe), 'launches versioned app-1.28.1\\Gemini.exe')
      assert.ok(launchScript.includes('--user-data-dir='), 'passes --user-data-dir for profile isolation')
      assert.ok(launchScript.includes('C:\\Profiles\\acc1'), 'targets account profileDir')
      assert.ok(launchScript.includes('LOCALAPPDATA'), 'isolates LOCALAPPDATA for argoLib auth storage')
      assert.ok(launchScript.includes('sys_preferences.json'), 'seeds argoLib sys_preferences.json')
      assert.ok(launchScript.includes('{"EnableProxyResolver":false}'), 'uses explicit account proxy without system proxy override')
      assert.ok(launchScript.includes('HTTPS_PROXY'), 'passes proxy via env var')
      assert.ok(launchScript.includes('NO_PROXY'), 'keeps localhost/127.0.0.1 OAuth callback direct')
      assert.equal(launchScript.includes('--proxy-server'), false, 'never passes blocked --proxy-server CLI flag')
    } finally {
      rmSync(fakeDir, { recursive: true, force: true })
    }
  })

  it('inherits resolveDefaultProxy, enables EnableProxyResolver, and surfaces isolated OAuth timeout diagnostics', async () => {
    const fakeDir = mkdtempSync(join(tmpdir(), 'win-gemini-proxy-'))
    const profileDir = join(fakeDir, 'profiles', 'gapp_2')
    try {
      const appDir = join(fakeDir, 'app-1.29.2')
      mkdirSync(appDir, { recursive: true })
      const versionedExe = join(appDir, 'Gemini.exe')
      writeFileSync(versionedExe, '', 'utf8')
      const logDir = join(profileDir, 'localappdata', 'Google', 'Gemini', 'logs')
      mkdirSync(logDir, { recursive: true })
      writeFileSync(
        join(logDir, 'gemini.log'),
        '[INFO] [account_manager.cc:1321] StartNewOAuth: user=user1\n[ERROR] [oauth_credential.cc:847] Failed to exchange auth code. Transport error: 86\n[ERROR] [account_manager.cc:1395] OAuth flow failed: DEADLINE_EXCEEDED: TIMEOUT_EXCEEDED\n',
        'utf8',
      )

      const scripts: string[] = []
      const driver = new WindowsGeminiDriver({
        platform: 'win32',
        exePath: join(fakeDir, 'Gemini.exe'),
        installDir: fakeDir,
        resolveDefaultProxy: () => 'http://127.0.0.1:17891',
        fileExists: (p) => p === join(fakeDir, 'Gemini.exe') || p === fakeDir || p === versionedExe || p === profileDir,
        runCommand: async (_cmd, args) => {
          const script = decodePsCommand(args)
          scripts.push(script)
          if (script.includes('Start-Process')) return okResult('{"ok":true,"pid":5151}')
          return okResult(JSON.stringify({ running: true, hasComposer: false, hasTaskMode: false }))
        },
      })

      const caps = await driver.launchAccount(makeAccount({
        driverKind: 'local-windows',
        profileDir,
      }))
      const launchScript = scripts.find((s) => s.includes('Start-Process')) ?? ''
      assert.ok(launchScript.includes('http://127.0.0.1:17891'), 'inherits DSH global proxy when account proxy is unset')
      assert.ok(launchScript.includes('{"EnableProxyResolver":true}'), 'enables native argoLib proxy resolver')
      assert.ok(launchScript.includes('Stop-ProfileGemini'), 'restarts stale unsigned-in isolated instance on launch')
      assert.equal(caps.appRunning, true)
      assert.equal(caps.taskMode, false)
      assert.ok(caps.diagnosticError?.includes('OAuth 令牌交换超时'), 'surfaces isolated OAuth token exchange timeout')
    } finally {
      rmSync(fakeDir, { recursive: true, force: true })
    }
  })

  it('detects unsigned-in default instance, surfaces default log OAuth timeout, and enables EnableProxyResolver on default launch', async () => {
    const fakeDir = mkdtempSync(join(tmpdir(), 'win-gemini-default-'))
    try {
      const appDir = join(fakeDir, 'app-1.29.2')
      mkdirSync(appDir, { recursive: true })
      const versionedExe = join(appDir, 'Gemini.exe')
      writeFileSync(versionedExe, '', 'utf8')
      const logDir = join(fakeDir, 'logs')
      mkdirSync(logDir, { recursive: true })
      writeFileSync(
        join(logDir, 'gemini.log'),
        '[INFO] [account_manager.cc:1321] StartNewOAuth: user=user1\n[ERROR] [oauth_credential.cc:847] Failed to exchange auth code. Transport error: 86\n[ERROR] [account_manager.cc:1395] OAuth flow failed: DEADLINE_EXCEEDED: TIMEOUT_EXCEEDED\n',
        'utf8',
      )

      const scripts: string[] = []
      const driver = new WindowsGeminiDriver({
        platform: 'win32',
        exePath: join(fakeDir, 'Gemini.exe'),
        installDir: fakeDir,
        resolveDefaultProxy: () => 'http://127.0.0.1:17891',
        fileExists: (p) => p === join(fakeDir, 'Gemini.exe') || p === fakeDir || p === versionedExe,
        runCommand: async (_cmd, args) => {
          const script = decodePsCommand(args)
          scripts.push(script)
          if (script.includes('Start-Process')) return okResult('{"ok":true,"pid":6161}')
          return okResult(JSON.stringify({ running: true, hasComposer: false, hasTaskMode: false }))
        },
      })

      const caps = await driver.launchAccount(makeAccount({ driverKind: 'local-windows' }))
      const launchScript = scripts.find((s) => s.includes('Start-Process')) ?? ''
      assert.ok(launchScript.includes('$effectiveLad'), 'writes sys_preferences.json for default LOCALAPPDATA too')
      assert.ok(launchScript.includes('{"EnableProxyResolver":true}'), 'enables native argoLib proxy resolver on default instance')
      assert.ok(launchScript.includes('if ($true -and (-not $probe.hasComposer))'), 'restarts stale unsigned-in default instance on launch')
      assert.equal(caps.appRunning, true)
      assert.equal(caps.taskMode, false, 'unsigned-in default window must never report taskMode/connected')
      assert.equal(caps.signedIn, false, 'unsigned-in default window reports signedIn: false')
      assert.ok(caps.diagnosticError?.includes('OAuth 令牌交换超时'), 'surfaces default OAuth token exchange timeout')
    } finally {
      rmSync(fakeDir, { recursive: true, force: true })
    }
  })

  it('distinguishes stopped signed-out vs stopped signed-in Windows profiles via Config/account_config', async () => {
    const fakeDir = mkdtempSync(join(tmpdir(), 'win-gemini-authfile-'))
    const profileOut = join(fakeDir, 'profiles', 'out')
    const profileIn = join(fakeDir, 'profiles', 'in')
    try {
      const exePath = join(fakeDir, 'Gemini.exe')
      writeFileSync(exePath, '', 'utf8')
      const savedAuthPath = join(profileIn, 'localappdata', 'Google', 'Gemini', 'Config', 'account_config')
      mkdirSync(join(profileIn, 'localappdata', 'Google', 'Gemini', 'Config'), { recursive: true })
      writeFileSync(savedAuthPath, 'auth', 'utf8')

      const driver = new WindowsGeminiDriver({
        platform: 'win32',
        exePath,
        installDir: fakeDir,
        fileExists: (p) => p === exePath || p === savedAuthPath,
        runCommand: async () => okResult(JSON.stringify({ running: false, hasComposer: false, hasTaskMode: false })),
      })

      const outCaps = await driver.probeAccount(makeAccount({ driverKind: 'local-windows', profileDir: profileOut }))
      assert.equal(outCaps.signedIn, false, 'stopped profile without account_config is 未登录')
      assert.equal(outCaps.taskMode, false)

      const inCaps = await driver.probeAccount(makeAccount({ driverKind: 'local-windows', profileDir: profileIn }))
      assert.equal(inCaps.signedIn, true, 'stopped profile with account_config is 已登录')
      assert.equal(inCaps.taskMode, true)

      const trayScripts: string[] = []
      const trayDriver = new WindowsGeminiDriver({
        platform: 'win32',
        exePath,
        installDir: fakeDir,
        fileExists: (p) => p === exePath || p === savedAuthPath,
        runCommand: async (_cmd, args) => {
          trayScripts.push(decodePsCommand(args))
          return okResult(JSON.stringify({ running: true, hasWindow: false, hasComposer: false, hasTaskMode: false }))
        },
      })
      const trayInCaps = await trayDriver.probeAccount(makeAccount({ driverKind: 'local-windows', profileDir: profileIn }))
      assert.equal(trayInCaps.signedIn, true, 'tray-minimized profile with saved auth stays 已登录')
      const trayOutCaps = await trayDriver.probeAccount(makeAccount({ driverKind: 'local-windows', profileDir: profileOut }))
      assert.equal(trayOutCaps.signedIn, false, 'tray-minimized profile without saved auth stays 未登录')
      assert.equal(
        trayScripts[0]?.includes("Get-Process -Name 'Gemini'"),
        false,
        'Get-GeminiWindow must never fall back to hijacking another profile window',
      )

      // Real-fs check: an empty 0-byte account_config must not count as signed in.
      const profileEmpty = join(fakeDir, 'profiles', 'empty')
      mkdirSync(join(profileEmpty, 'localappdata', 'Google', 'Gemini', 'Config'), { recursive: true })
      writeFileSync(join(profileEmpty, 'localappdata', 'Google', 'Gemini', 'Config', 'account_config'), '', 'utf8')
      const realFsDriver = new WindowsGeminiDriver({
        platform: 'win32',
        exePath,
        installDir: fakeDir,
        runCommand: async () => okResult(JSON.stringify({ running: false, hasWindow: false, hasComposer: false, hasTaskMode: false })),
      })
      const emptyCaps = await realFsDriver.probeAccount(makeAccount({ driverKind: 'local-windows', profileDir: profileEmpty }))
      assert.equal(emptyCaps.signedIn, false, '0-byte account_config is rejected as unsigned')
    } finally {
      rmSync(fakeDir, { recursive: true, force: true })
    }
  })

  it('dispatches task via PowerShell UIA with handoff instructions', async () => {
    const calls: Array<{ cmd: string; script: string }> = []
    const driver = new WindowsGeminiDriver({
      platform: 'win32',
      exePath: 'C:\\Gemini\\Gemini.exe',
      fileExists: () => true,
      runCommand: async (cmd, args) => {
        const script = decodePsCommand(args)
        calls.push({ cmd, script })
        if (script.includes('hasTaskMode')) {
          return okResult(JSON.stringify({ running: true, hasComposer: true, hasTaskMode: true }))
        }
        return okResult(JSON.stringify({ ok: true }))
      },
    })
    const spec = buildHandoffJobSpec('D:/win-repo', 'job_win_1')
    const receipt = await driver.dispatchTask({
      spec,
      account: makeAccount({ driverKind: 'local-windows' }),
      promptText: 'Summarize repo',
    })
    assert.equal(receipt.jobId, 'job_win_1')
    assert.equal(calls.length, 1, 'dispatches directly without downgrading via stale probeAccount')
    assert.equal(calls[0]!.cmd, 'powershell.exe')
    const b64Matches = [...calls[0]!.script.matchAll(/FromBase64String\('([^']+)'\)/g)]
    const promptDecoded = b64Matches[0]?.[1] ? Buffer.from(b64Matches[0][1], 'base64').toString('utf8') : ''
    const projDecoded = b64Matches[1]?.[1] ? Buffer.from(b64Matches[1][1], 'base64').toString('utf8') : ''
    assert.ok(promptDecoded.includes(spec.promptFile), 'prompt includes handoff prompt file path')
    assert.equal(projDecoded, 'D:\\win-repo', 'passes normalized project dir separately for background desktop binding')
    assert.ok(calls[0]!.script.includes('ValuePattern'))
    assert.ok(calls[0]!.script.includes('if (isBg && allowBgFolderDialog'), 'only runs #32770 folder picker inside isolated background desktop')
    assert.ok(calls[0]!.script.includes('DshWinDesktop'), 'uses kernel-isolated Win32 desktop UIA engine')
  })

  it('supports moveToBackground onto DshGeminiBg and focusForTakeover fallback back to Default desktop', async () => {
    const scripts: string[] = []
    const driver = new WindowsGeminiDriver({
      platform: 'win32',
      exePath: 'C:\\Gemini\\Gemini.exe',
      fileExists: () => true,
      runCommand: async (_cmd, args) => {
        const script = decodePsCommand(args)
        scripts.push(script)
        if (script.includes('::FocusJson') && !script.includes('::SpawnOnDesktop')) {
          return okResult(JSON.stringify({ ok: false }))
        }
        if (script.includes('::ProbeJson') && !script.includes('::SpawnOnDesktop')) {
          return okResult(JSON.stringify({ running: true, hasWindow: true, desktop: 'background', hasComposer: true, hasTaskMode: true }))
        }
        return okResult(JSON.stringify({ ok: true, pid: 1234, desktop: 'background' }))
      },
    })
    const acc = makeAccount({ driverKind: 'local-windows', profileDir: 'C:\\profiles\\bg1' })
    const caps = await driver.moveToBackground(acc)
    assert.equal(caps.desktop, 'background')
    assert.ok(scripts[0]!.includes('::SpawnOnDesktop'), 'moveToBackground spawns onto isolated DshGeminiBg desktop')
    assert.ok(scripts[0]!.includes('$wantBg = $true'))

    scripts.length = 0
    const focused = await driver.focusForTakeover('job_1', acc)
    assert.equal(focused, true)
    assert.ok(scripts.some((s) => s.includes('::SpawnOnDesktop') && s.includes('$wantBg = $false')), 'focusForTakeover relaunches onto Default desktop when hidden in background')

    const pollScripts: string[] = []
    const pollDriver = new WindowsGeminiDriver({
      platform: 'win32',
      exePath: 'C:\\Gemini\\Gemini.exe',
      fileExists: () => true,
      runCommand: async (_cmd, args) => {
        const s = decodePsCommand(args)
        pollScripts.push(s)
        if (pollScripts.length === 1) {
          return okResult(JSON.stringify({
            phase: 'running',
            message: '已自动允许访问当前项目目录',
            autoAllowed: true,
          }))
        }
        return okResult(JSON.stringify({
          phase: 'awaiting_takeover',
          takeoverReason: 'Allow access to the following folder(s): D:\\proj',
        }))
      },
    })
    const autoEvt = await pollDriver.pollStatus('job_1', undefined, acc, 'D:/proj/dsh-agy-link')
    assert.equal(autoEvt?.phase, 'running')
    assert.ok(pollScripts[0]?.includes(Buffer.from('D:\\proj\\dsh-agy-link', 'utf8').toString('base64')), 'passes normalized projectDir for exact-match auto-Allow')
    const evt = await pollDriver.pollStatus('job_1', undefined, acc, 'D:/proj/other')
    assert.equal(evt?.phase, 'awaiting_takeover')
    assert.ok(evt?.takeoverReason?.includes('D:\\proj'))
  })
})

describe('RemoteGeminiWorkerDriver', () => {
  it('supports capabilities, health, dispatch, pollStatus, focusForTakeover, and cancelTask with Bearer auth', async () => {
    const requests: Array<{ url: string; method: string; auth?: string; body?: string }> = []
    const fetchImpl: FetchLike = async (input, init) => {
      requests.push({
        url: input,
        method: init?.method ?? 'GET',
        ...(init?.headers?.Authorization ? { auth: init.headers.Authorization } : {}),
        ...(init?.body ? { body: init.body } : {}),
      })
      if (input.endsWith('/capabilities')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ taskMode: true, connectedFolders: true, maxConcurrentTasks: 12 }),
          text: async () => '',
        }
      }
      if (input.endsWith('/dispatch')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ jobId: 'job_remote_1', threadTitle: 'Remote Task', startedAt: 12345 }),
          text: async () => '',
        }
      }
      if (input.includes('/status/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ts: 100, phase: 'running', summary: 'working' }),
          text: async () => '',
        }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true }),
        text: async () => 'ok',
      }
    }

    const endpoint = 'https://mac-worker.local:8787'
    const driver = new RemoteGeminiWorkerDriver({
      defaultEndpoint: endpoint,
      authToken: 'secret-token',
      fetchImpl,
    })

    const caps = await driver.probeCapabilities()
    assert.equal(caps.platform, 'remote')
    assert.equal(caps.taskMode, true)
    assert.equal(caps.maxConcurrentTasks, 12)

    await driver.ensureRunning()

    const acc = makeAccount({ driverKind: 'remote-worker', workerEndpoint: endpoint })
    await driver.switchAccount(acc)
    const receipt = await driver.dispatchTask({
      spec: buildHandoffJobSpec('/tmp/linux-repo', 'job_remote_1'),
      account: acc,
      promptText: 'Run audit',
    })
    assert.equal(receipt.jobId, 'job_remote_1')
    assert.equal(receipt.threadTitle, 'Remote Task')

    const status = await driver.pollStatus('job_remote_1')
    assert.equal(status?.phase, 'running')
    assert.equal(await driver.focusForTakeover('job_remote_1'), true)
    await driver.cancelTask('job_remote_1')

    assert.equal(requests.length, 6)
    for (const r of requests) {
      assert.equal(r.auth, 'Bearer secret-token')
    }
  })

  it('throws DRIVER_UNAVAILABLE when no remote endpoint is configured', async () => {
    const driver = new RemoteGeminiWorkerDriver()
    await assert.rejects(() => driver.ensureRunning(), /DRIVER_UNAVAILABLE/)
  })
})
