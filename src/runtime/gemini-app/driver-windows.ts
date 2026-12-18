// Windows native Gemini.exe driver with automatic capability detection:
// supports Task Mode + Connected Folders when present in installed builds, and
// gracefully falls back to Chat Mode + UTF-8 context inlining on older builds.

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type {
  DriverCapabilities,
  GeminiAppAccount,
} from '../../common/gemini-app-types.ts'
import type {
  DispatchTaskReceipt,
  DispatchTaskRequest,
  GeminiDesktopDriver,
} from './driver.ts'
import type { CommandRunner, ExecCommandResult } from './driver-macos.ts'
import defaultSelectors from './selectors.json' with { type: 'json' }

export interface WindowsGeminiDriverOptions {
  readonly exePath?: string
  readonly cuaDriverBin?: string
  readonly platform?: NodeJS.Platform
  readonly fileExists?: (path: string) => boolean
  readonly runCommand?: CommandRunner
}

function defaultExePath(): string {
  const localAppData = process.env.LOCALAPPDATA ?? ''
  return localAppData ? join(localAppData, defaultSelectors.windows.exeRelativePath) : ''
}

function defaultWinRunCommand(
  cmd: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<ExecCommandResult> {
  return new Promise((resolve, reject) => {
    execFile(cmd, [...args], { signal, timeout: 25_000, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          reject(new Error(`DRIVER_UNAVAILABLE: binary not found (${cmd})`))
          return
        }
        const exitCode = typeof (err as { code?: unknown }).code === 'number'
          ? ((err as { code: number }).code)
          : 1
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? err.message), exitCode })
        return
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), exitCode: 0 })
    })
  })
}

export class WindowsGeminiDriver implements GeminiDesktopDriver {
  readonly kind = 'local-windows' as const
  private readonly exePath: string
  private readonly cuaDriverBin: string
  private readonly platform: NodeJS.Platform
  private readonly fileExists: (path: string) => boolean
  private readonly runCommand: CommandRunner

  constructor(opts: WindowsGeminiDriverOptions = {}) {
    this.exePath = opts.exePath ?? defaultExePath()
    this.cuaDriverBin = opts.cuaDriverBin ?? 'cua-driver.exe'
    this.platform = opts.platform ?? process.platform
    this.fileExists = opts.fileExists ?? existsSync
    this.runCommand = opts.runCommand ?? defaultWinRunCommand
  }

  async probeCapabilities(signal?: AbortSignal): Promise<DriverCapabilities> {
    const isWin = this.platform === 'win32'
    const hasExe = isWin && this.exePath !== '' && this.fileExists(this.exePath)
    let supportsTaskMode = false
    if (hasExe) {
      try {
        const probe = await this.runCommand(
          this.cuaDriverBin,
          ['call', 'probe_gemini_capabilities', '--exe', this.exePath],
          signal,
        )
        supportsTaskMode = probe.exitCode === 0 && /taskMode\s*[:=]\s*true/i.test(probe.stdout)
      } catch {
        supportsTaskMode = false
      }
    }
    return {
      platform: 'win32',
      driverKind: 'local-windows',
      taskMode: supportsTaskMode,
      connectedFolders: supportsTaskMode,
      backgroundDelivery: hasExe,
      multiAccountMode: hasExe ? 'multi-profile' : 'single',
      maxConcurrentTasks: supportsTaskMode ? 15 : 4,
      supportsDynamicProxy: true,
    }
  }

  async ensureRunning(signal?: AbortSignal, _account?: GeminiAppAccount): Promise<void> {
    if (this.platform !== 'win32') {
      throw new Error('DRIVER_UNAVAILABLE: local-windows driver requires Windows')
    }
    if (!this.exePath || !this.fileExists(this.exePath)) {
      throw new Error(`DRIVER_UNAVAILABLE: Gemini.exe not found at ${this.exePath || '%LOCALAPPDATA%\\Google\\Gemini\\Gemini.exe'}`)
    }
    const res = await this.runCommand(
      this.cuaDriverBin,
      ['call', 'launch_app', '--app', this.exePath],
      signal,
    )
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || 'failed to launch Gemini.exe')
    }
  }

  async getCurrentAccount(signal?: AbortSignal): Promise<{ email?: string; accountId?: string } | null> {
    if (this.platform !== 'win32' || !this.exePath || !this.fileExists(this.exePath)) return null
    try {
      const res = await this.runCommand(
        this.cuaDriverBin,
        ['call', 'get_window_state', '--app', this.exePath],
        signal,
      )
      if (res.exitCode !== 0) return null
      const match = res.stdout.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/)
      return match ? { email: match[0] } : null
    } catch {
      return null
    }
  }

  async switchAccount(account: GeminiAppAccount, signal?: AbortSignal): Promise<void> {
    if (account.profileDir) {
      const args = [`--user-data-dir=${account.profileDir}`]
      if (account.proxyUrl) args.push(`--proxy-server=${account.proxyUrl}`)
      const res = await this.runCommand(this.exePath, args, signal)
      if (res.exitCode !== 0) {
        throw new Error(res.stderr.trim() || `failed to launch Gemini.exe profile ${account.profileDir}`)
      }
      return
    }
    if (!account.email) return
    const res = await this.runCommand(
      this.cuaDriverBin,
      ['call', 'switch_account', '--app', this.exePath, '--email', account.email],
      signal,
    )
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || `UI_SELECTOR_DRIFT: unable to switch Gemini.exe account to ${account.email}`)
    }
  }

  async dispatchTask(req: DispatchTaskRequest): Promise<DispatchTaskReceipt> {
    const caps = await this.probeCapabilities(req.signal)
    const args = [
      'call',
      caps.taskMode ? 'dispatch_gemini_task' : 'dispatch_gemini_chat',
      '--app',
      this.exePath,
      '--workdir',
      req.spec.workdir,
      '--prompt-file',
      req.spec.promptFile,
      '--progress-file',
      req.spec.progressFile,
      '--result-file',
      req.spec.resultFile,
    ]
    if (req.modelHint) args.push('--model', req.modelHint)
    if (!req.account.profileDir && req.proxyEndpoint) args.push('--proxy-server', req.proxyEndpoint)
    const res = await this.runCommand(this.cuaDriverBin, args, req.signal)
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || 'EXECUTION_FAILED: Windows Gemini.exe dispatch failed')
    }
    return {
      jobId: req.spec.jobId,
      startedAt: Date.now(),
    }
  }

  async cancelTask(jobId: string, _account?: GeminiAppAccount): Promise<void> {
    if (this.platform !== 'win32') return
    await this.runCommand(this.cuaDriverBin, [
      'call',
      'cancel_gemini_task',
      '--app',
      this.exePath,
      '--job-id',
      jobId,
    ]).catch(() => undefined)
  }
}
