// macOS native /Applications/Gemini.app (com.google.GeminiMacOS) driver.
// Uses native macOS `osascript -l JavaScript` (System Events Accessibility),
// `defaults`, and `open -g -a` with zero external third-party binaries, while
// keeping filesystem & command execution injectable for offline unit tests.

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  buildHandoffInstructionPrompt,
  normalizeWorkspacePathForPlatform,
} from '../../common/gemini-app-paths.ts'
import type {
  DriverCapabilities,
  GeminiAppAccount,
} from '../../common/gemini-app-types.ts'
import type {
  ChatMediaPollRequest,
  ChatMediaPollSnapshot,
  DispatchTaskReceipt,
  DispatchTaskRequest,
  GeminiDesktopDriver,
} from './driver.ts'
import {
  buildMacOsChatDispatchJxa,
  buildMacOsPollChatMediaJxa,
  parseMacOsChatMediaPoll,
} from './macos-chat-ax.ts'
import {
  buildMacOsApprovePendingJxa,
  buildMacOsCancelJxa,
  buildMacOsDispatchJxa,
  buildMacOsProbeJxa,
  readLocalGeminiMacOsMeta,
  type MacOsAxProbeResult,
} from './macos-account-probe.ts'
import defaultSelectors from './selectors.json' with { type: 'json' }

export interface ExecCommandResult {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}

export type CommandRunner = (
  cmd: string,
  args: readonly string[],
  signal?: AbortSignal,
) => Promise<ExecCommandResult>

export interface MacOsGeminiDriverOptions {
  readonly appPath?: string
  readonly processName?: string
  readonly platform?: NodeJS.Platform
  readonly homeDir?: string
  readonly fileExists?: (path: string) => boolean
  readonly runCommand?: CommandRunner
}

function defaultRunCommand(
  cmd: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<ExecCommandResult> {
  return new Promise((resolve, reject) => {
    execFile(cmd, [...args], { signal, timeout: 25_000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code === 'ENOENT') {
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

function parseAxProbeJson(raw: string): MacOsAxProbeResult | null {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const parsed = JSON.parse(trimmed) as Partial<MacOsAxProbeResult>
    if (typeof parsed.running !== 'boolean') return null
    return {
      running: parsed.running,
      accessibilityGranted: parsed.accessibilityGranted !== false,
      hasComposer: parsed.hasComposer === true,
      ...(typeof parsed.windowTitle === 'string' && parsed.windowTitle ? { windowTitle: parsed.windowTitle } : {}),
      ...(typeof parsed.activeModel === 'string' && parsed.activeModel ? { activeModel: parsed.activeModel } : {}),
      ...(typeof parsed.connectedFolder === 'string' && parsed.connectedFolder ? { connectedFolder: parsed.connectedFolder } : {}),
      ...(typeof parsed.error === 'string' && parsed.error ? { error: parsed.error } : {}),
    }
  } catch {
    return null
  }
}

export class MacOsGeminiDriver implements GeminiDesktopDriver {
  readonly kind = 'local-macos' as const
  private readonly appPath: string
  private readonly processName: string
  private readonly platform: NodeJS.Platform
  private readonly homeDir: string | undefined
  private readonly fileExists: (path: string) => boolean
  private readonly runCommand: CommandRunner

  constructor(opts: MacOsGeminiDriverOptions = {}) {
    this.appPath = opts.appPath ?? defaultSelectors.macos.appPath
    this.processName = opts.processName ?? defaultSelectors.macos.processName
    this.platform = opts.platform ?? process.platform
    this.homeDir = opts.homeDir ?? (opts.runCommand ? undefined : homedir())
    this.fileExists = opts.fileExists ?? existsSync
    this.runCommand = opts.runCommand ?? defaultRunCommand
  }

  private async readAppVersion(signal?: AbortSignal): Promise<string | undefined> {
    try {
      const infoPlist = join(this.appPath, 'Contents', 'Info')
      const res = await this.runCommand('defaults', ['read', infoPlist, 'CFBundleShortVersionString'], signal)
      if (res.exitCode === 0 && res.stdout.trim()) return res.stdout.trim()
      return undefined
    } catch {
      return undefined
    }
  }

  private async probeAxState(signal?: AbortSignal): Promise<MacOsAxProbeResult> {
    try {
      const res = await this.runCommand('osascript', ['-l', 'JavaScript', '-e', buildMacOsProbeJxa(this.processName)], signal)
      const parsed = parseAxProbeJson(res.stdout)
      if (parsed) return parsed
      if (res.exitCode !== 0) {
        const msg = res.stderr.trim()
        const denied = /not allowed|assistive|accessibility|-25211|-1719/i.test(msg)
        return {
          running: false,
          accessibilityGranted: !denied,
          hasComposer: false,
          ...(msg ? { error: msg } : {}),
        }
      }
      return { running: false, accessibilityGranted: true, hasComposer: false }
    } catch (err) {
      return {
        running: false,
        accessibilityGranted: false,
        hasComposer: false,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  async probeCapabilities(signal?: AbortSignal): Promise<DriverCapabilities> {
    const isMac = this.platform === 'darwin'
    const hasApp = isMac && this.fileExists(this.appPath)
    if (!isMac || !hasApp) {
      return {
        platform: 'darwin',
        driverKind: 'local-macos',
        taskMode: false,
        connectedFolders: false,
        backgroundDelivery: false,
        multiAccountMode: 'single',
        maxConcurrentTasks: 15,
        supportsDynamicProxy: true,
        ...(isMac ? { diagnosticError: `未找到 ${this.appPath}` } : { diagnosticError: '需要 macOS 环境' }),
      }
    }

    const [appVersion, ax, localMeta] = await Promise.all([
      this.readAppVersion(signal),
      this.probeAxState(signal),
      Promise.resolve(this.homeDir ? readLocalGeminiMacOsMeta(this.homeDir) : {}),
    ])
    const axOk = ax.accessibilityGranted
    const diagnosticError = !axOk
      ? 'PERMISSION_DENIED: 请在「系统设置 → 隐私与安全性 → 辅助功能」中允许 DSH / 终端控制 Gemini'
      : ax.error

    return {
      platform: 'darwin',
      driverKind: 'local-macos',
      taskMode: hasApp && axOk,
      connectedFolders: hasApp && axOk,
      backgroundDelivery: hasApp && axOk,
      multiAccountMode: 'single',
      maxConcurrentTasks: 15,
      supportsDynamicProxy: true,
      appRunning: ax.running,
      accessibilityGranted: axOk,
      ...(appVersion ? { appVersion } : {}),
      ...(localMeta.accountHint ? { detectedAccountHint: localMeta.accountHint } : {}),
      ...(ax.activeModel ? { activeModel: ax.activeModel } : {}),
      ...(ax.connectedFolder ? { connectedFolder: ax.connectedFolder } : {}),
      ...(diagnosticError ? { diagnosticError } : {}),
    }
  }

  async ensureRunning(signal?: AbortSignal, _account?: GeminiAppAccount): Promise<void> {
    if (this.platform !== 'darwin') {
      throw new Error('DRIVER_UNAVAILABLE: local-macos driver requires macOS')
    }
    if (!this.fileExists(this.appPath)) {
      throw new Error(`DRIVER_UNAVAILABLE: Gemini.app not found at ${this.appPath}`)
    }
    const probe = await this.probeAxState(signal)
    if (!probe.running || !probe.hasComposer) {
      const launch = await this.runCommand('open', ['-g', '-a', this.appPath], signal)
      if (launch.exitCode !== 0) {
        throw new Error(launch.stderr.trim() || `DRIVER_UNAVAILABLE: failed to launch ${this.appPath}`)
      }
    }
    const verify = probe.running && probe.hasComposer ? probe : await this.probeAxState(signal)
    if (!verify.accessibilityGranted) {
      throw new Error('PERMISSION_DENIED: macOS Accessibility permission is required to automate Gemini.app')
    }
  }

  async getCurrentAccount(signal?: AbortSignal): Promise<{ email?: string; accountId?: string } | null> {
    if (this.platform !== 'darwin') return null
    const localMeta = this.homeDir ? readLocalGeminiMacOsMeta(this.homeDir) : {}
    if (localMeta.email || localMeta.accountSlot) {
      return {
        ...(localMeta.email ? { email: localMeta.email } : {}),
        ...(localMeta.accountSlot ? { accountId: localMeta.accountSlot } : {}),
      }
    }
    // Fallback for injected test runners that inspect AX/window state via command stdout
    const res = await this.runCommand(
      'osascript',
      ['-l', 'JavaScript', '-e', buildMacOsProbeJxa(this.processName)],
      signal,
    ).catch(() => null)
    if (res && res.exitCode === 0) {
      const match = res.stdout.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/)
      if (match) return { email: match[0] }
    }
    return null
  }

  async switchAccount(account: GeminiAppAccount, signal?: AbortSignal): Promise<void> {
    if (!account.email) return
    const current = await this.getCurrentAccount(signal)
    if (!current?.email) return
    if (current.email.toLowerCase() === account.email.toLowerCase()) return
    throw new Error(
      `AUTH_REQUIRED: Gemini.app is currently signed in as ${current.email}, expected ${account.email} (please switch account in Gemini.app)`,
    )
  }

  async dispatchTask(req: DispatchTaskRequest): Promise<DispatchTaskReceipt> {
    if (req.appMode === 'chat') {
      const script = buildMacOsChatDispatchJxa({
        processName: this.processName,
        promptText: req.promptText,
        chatTool: req.chatTool ?? 'none',
        startNewChat: req.isFollowUp !== true,
      })
      const res = await this.runCommand('osascript', ['-l', 'JavaScript', '-e', script], req.signal)
      if (res.exitCode !== 0) {
        const msg = res.stderr.trim()
        if (/not allowed|assistive|accessibility|-25211|-1719/i.test(msg)) {
          throw new Error(`PERMISSION_DENIED: ${msg}`)
        }
        throw new Error(msg || 'EXECUTION_FAILED: macOS Gemini.app chat dispatch failed')
      }
      return { jobId: req.spec.jobId, startedAt: Date.now() }
    }

    const norm = normalizeWorkspacePathForPlatform(
      req.spec.workdir,
      'darwin',
      this.homeDir ? { homeDir: this.homeDir } : {},
    )
    const handoffInstruction = buildHandoffInstructionPrompt(
      req.spec,
      'darwin',
      this.homeDir ? { homeDir: this.homeDir } : {},
    )

    const script = buildMacOsDispatchJxa({
      processName: this.processName,
      promptText: handoffInstruction,
      ...(norm.workdir ? { projectDir: norm.workdir } : {}),
      startNewChat: true,
      preferTaskMode: true,
    })
    const res = await this.runCommand('osascript', ['-l', 'JavaScript', '-e', script], req.signal)
    if (res.exitCode !== 0) {
      const msg = res.stderr.trim()
      if (/not allowed|assistive|accessibility|-25211|-1719/i.test(msg)) {
        throw new Error(`PERMISSION_DENIED: ${msg}`)
      }
      throw new Error(msg || 'EXECUTION_FAILED: macOS Gemini.app task dispatch failed')
    }
    return {
      jobId: req.spec.jobId,
      startedAt: Date.now(),
    }
  }

  async focusForTakeover(jobId: string, _account?: GeminiAppAccount): Promise<boolean> {
    if (this.platform !== 'darwin') return false
    const res = await this.runCommand('open', ['-a', this.appPath])
    return res.exitCode === 0 && jobId.length > 0
  }

  async approvePendingPrompt(signal?: AbortSignal): Promise<string | null> {
    if (this.platform !== 'darwin' || signal?.aborted) return null
    try {
      const res = await this.runCommand(
        'osascript',
        ['-l', 'JavaScript', '-e', buildMacOsApprovePendingJxa(this.processName)],
        signal,
      )
      if (res.exitCode !== 0) return null
      const raw = res.stdout.trim()
      if (!raw.startsWith('{')) return null
      const parsed = JSON.parse(raw) as { pressed?: unknown; label?: unknown }
      if (parsed.pressed !== true) return null
      const label = typeof parsed.label === 'string' && parsed.label ? parsed.label : 'Allow'
      return label.replace(/^tab_stop_/, '')
    } catch {
      return null
    }
  }

  async pollChatMediaTurn(req: ChatMediaPollRequest): Promise<ChatMediaPollSnapshot | null> {
    if (this.platform !== 'darwin' || req.signal?.aborted) return null
    const script = buildMacOsPollChatMediaJxa({
      processName: this.processName,
      chatTool: req.chatTool,
      ...(req.autoConfirmResearch ? { autoConfirmResearch: true } : {}),
      ...(req.triggerDownload ? { triggerDownload: true } : {}),
    })
    const res = await this.runCommand('osascript', ['-l', 'JavaScript', '-e', script], req.signal).catch(() => null)
    if (!res || res.exitCode !== 0) return null
    return parseMacOsChatMediaPoll(res.stdout)
  }

  prepareDownloadDir(_account: GeminiAppAccount, _baseDownloadRoot: string): string | null {
    return this.homeDir ? join(this.homeDir, 'Downloads') : null
  }

  async cancelTask(jobId: string, _account?: GeminiAppAccount): Promise<void> {
    if (this.platform !== 'darwin' || !jobId) return
    await this.runCommand(
      'osascript',
      ['-l', 'JavaScript', '-e', buildMacOsCancelJxa(this.processName)],
    ).catch(() => undefined)
  }
}
