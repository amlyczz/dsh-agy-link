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
  })
})

describe('WindowsGeminiDriver', () => {
  it('auto-detects Task Mode vs Chat Mode fallback from capability probe', async () => {
    const taskCapable = new WindowsGeminiDriver({
      platform: 'win32',
      exePath: 'C:\\Gemini\\Gemini.exe',
      fileExists: () => true,
      runCommand: async () => okResult('taskMode: true'),
    })
    const caps1 = await taskCapable.probeCapabilities()
    assert.equal(caps1.taskMode, true)
    assert.equal(caps1.connectedFolders, true)
    assert.equal(caps1.multiAccountMode, 'multi-profile')
    assert.equal(caps1.maxConcurrentTasks, 15)

    const chatFallback = new WindowsGeminiDriver({
      platform: 'win32',
      exePath: 'C:\\Gemini\\Gemini.exe',
      fileExists: () => true,
      runCommand: async () => okResult('taskMode: false'),
    })
    const caps2 = await chatFallback.probeCapabilities()
    assert.equal(caps2.taskMode, false)
    assert.equal(caps2.connectedFolders, false)
    assert.equal(caps2.maxConcurrentTasks, 4)
  })

  it('launches isolated --user-data-dir and --proxy-server when profileDir is configured', async () => {
    const calls: Array<{ cmd: string; args: readonly string[] }> = []
    const driver = new WindowsGeminiDriver({
      platform: 'win32',
      exePath: 'C:\\Gemini\\Gemini.exe',
      fileExists: () => true,
      runCommand: async (cmd, args) => {
        calls.push({ cmd, args })
        return okResult('ok')
      },
    })
    await driver.switchAccount(
      makeAccount({
        driverKind: 'local-windows',
        profileDir: 'C:\\Profiles\\acc1',
        proxyUrl: 'http://proxy-a.local:7890',
      }),
    )
    assert.equal(calls.length, 1)
    assert.equal(calls[0]!.cmd, 'C:\\Gemini\\Gemini.exe')
    assert.deepEqual(calls[0]!.args, [
      '--user-data-dir=C:\\Profiles\\acc1',
      '--proxy-server=http://proxy-a.local:7890',
    ])
  })

  it('dispatches dispatch_gemini_chat when Task Mode is unavailable', async () => {
    const calls: Array<{ cmd: string; args: readonly string[] }> = []
    const driver = new WindowsGeminiDriver({
      platform: 'win32',
      exePath: 'C:\\Gemini\\Gemini.exe',
      fileExists: () => true,
      runCommand: async (cmd, args) => {
        calls.push({ cmd, args })
        if (args.includes('probe_gemini_capabilities')) return okResult('taskMode: false')
        return okResult('ok')
      },
    })
    const spec = buildHandoffJobSpec('/tmp/win-repo', 'job_win_1')
    const receipt = await driver.dispatchTask({
      spec,
      account: makeAccount({ driverKind: 'local-windows' }),
      promptText: 'Summarize repo',
    })
    assert.equal(receipt.jobId, 'job_win_1')
    assert.ok(calls[1]!.args.includes('dispatch_gemini_chat'))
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
