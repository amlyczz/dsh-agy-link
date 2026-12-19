// Windows native Gemini.exe driver using PowerShell + Windows UI Automation
// (System.Windows.Automation) and versioned Electron `--user-data-dir` profile
// isolation — zero external third-party binaries, full multi-account support.

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  buildHandoffInstructionPrompt,
  normalizeWorkspacePathForPlatform,
} from '../../common/gemini-app-paths.ts'
import { targetModelPickerHint } from '../../common/gemini-app-models.ts'
import type {
  DriverCapabilities,
  GeminiAppAccount,
  GeminiAppUsageLimits,
  HandoffProgressEvent,
} from '../../common/gemini-app-types.ts'
import type {
  DispatchTaskReceipt,
  DispatchTaskRequest,
  GeminiDesktopDriver,
  NativeTurnPollRequest,
  NativeTurnSnapshot,
} from './driver.ts'
import type { CommandRunner, ExecCommandResult } from './driver-macos.ts'
import defaultSelectors from './selectors.json' with { type: 'json' }
import {
  buildWindowsCancelPs,
  buildWindowsDispatchPs,
  buildWindowsFocusPs,
  buildWindowsLaunchPs,
  buildWindowsPollStatusPs,
  buildWindowsProbePs,
  buildWindowsReadTurnPs,
  buildWindowsUsagePs,
  encodePowerShellCommand,
  hasSavedGeminiAuth,
  readLocalGeminiWinMeta,
  readProfileAuthFailureHint,
  resolveVersionedGeminiExe,
  type WindowsUiaProbeResult,
} from './windows-account-probe.ts'

export interface WindowsGeminiDriverOptions {
  readonly exePath?: string
  readonly powershellBin?: string
  readonly platform?: NodeJS.Platform
  readonly installDir?: string
  readonly resolveDefaultProxy?: () => string | undefined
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
  timeoutMs = 25_000,
): Promise<ExecCommandResult> {
  let tmpScriptPath: string | undefined
  let finalArgs: string[] = [...args]
  const encIdx = finalArgs.indexOf('-EncodedCommand')
  if (encIdx >= 0 && typeof finalArgs[encIdx + 1] === 'string' && finalArgs[encIdx + 1]!.length > 20_000) {
    // Windows CreateProcess caps command lines at 32,767 chars; fall back to a
    // short-lived UTF-8-BOM script file for large payloads (e.g. C# UIA helper).
    const decoded = Buffer.from(finalArgs[encIdx + 1]!, 'base64').toString('utf16le')
    tmpScriptPath = join(tmpdir(), `dsh-gemini-ps-${process.pid}-${randomUUID().slice(0, 8)}.ps1`)
    writeFileSync(tmpScriptPath, `\ufeff${decoded}`, 'utf8')
    finalArgs = [...finalArgs.slice(0, encIdx), '-File', tmpScriptPath, ...finalArgs.slice(encIdx + 2)]
  }
  const cleanup = (): void => {
    if (!tmpScriptPath) return
    try { unlinkSync(tmpScriptPath) } catch (err) { void err }
  }
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      finalArgs,
      { signal, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        cleanup()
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
      },
    )
  })
}

function parseWinProbeJson(raw: string): WindowsUiaProbeResult | null {
  const trimmed = raw.trim()
  const jsonStart = trimmed.indexOf('{')
  if (jsonStart < 0) return null
  try {
    const parsed = JSON.parse(trimmed.slice(jsonStart)) as Partial<WindowsUiaProbeResult>
    if (typeof parsed.running !== 'boolean') return null
    return {
      running: parsed.running,
      ...(typeof parsed.hasWindow === 'boolean' ? { hasWindow: parsed.hasWindow } : {}),
      hasComposer: parsed.hasComposer === true,
      hasTaskMode: parsed.hasTaskMode === true,
      ...(parsed.desktop === 'background' || parsed.desktop === 'default' ? { desktop: parsed.desktop } : {}),
      ...(typeof parsed.windowTitle === 'string' && parsed.windowTitle ? { windowTitle: parsed.windowTitle } : {}),
      ...(typeof parsed.activeModel === 'string' && parsed.activeModel ? { activeModel: parsed.activeModel } : {}),
      ...(typeof parsed.email === 'string' && parsed.email ? { email: parsed.email } : {}),
      ...(typeof parsed.connectedFolder === 'string' && parsed.connectedFolder ? { connectedFolder: parsed.connectedFolder } : {}),
      ...(typeof parsed.error === 'string' && parsed.error ? { error: parsed.error } : {}),
    }
  } catch {
    return null
  }
}

export class WindowsGeminiDriver implements GeminiDesktopDriver {
  readonly kind = 'local-windows' as const
  private readonly exePath: string
  private readonly powershellBin: string
  private readonly platform: NodeJS.Platform
  private readonly installDir: string | undefined
  private readonly resolveDefaultProxy: (() => string | undefined) | undefined
  private readonly fileExists: (path: string) => boolean
  private readonly customRunCommand: boolean
  private readonly runCommand: CommandRunner

  constructor(opts: WindowsGeminiDriverOptions = {}) {
    this.exePath = opts.exePath ?? defaultExePath()
    this.powershellBin = opts.powershellBin ?? 'powershell.exe'
    this.platform = opts.platform ?? process.platform
    this.installDir = opts.installDir ?? (opts.runCommand ? undefined : (this.exePath ? dirname(this.exePath) : undefined))
    this.resolveDefaultProxy = opts.resolveDefaultProxy
    this.fileExists = opts.fileExists ?? existsSync
    this.customRunCommand = opts.runCommand !== undefined
    this.runCommand = opts.runCommand ?? defaultWinRunCommand
  }

  private launchExePath(): string {
    return resolveVersionedGeminiExe(this.installDir, this.exePath, this.fileExists)
  }

  private runPowerShell(script: string, signal?: AbortSignal, timeoutMs?: number): Promise<ExecCommandResult> {
    const encoded = encodePowerShellCommand(script)
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded]
    if (!this.customRunCommand && timeoutMs !== undefined) {
      return defaultWinRunCommand(this.powershellBin, args, signal, timeoutMs)
    }
    return this.runCommand(this.powershellBin, args, signal)
  }

  private async probeUiaState(signal?: AbortSignal, profileDir?: string): Promise<WindowsUiaProbeResult> {
    try {
      const res = await this.runPowerShell(buildWindowsProbePs(profileDir), signal)
      const parsed = parseWinProbeJson(res.stdout)
      if (parsed) return parsed
      if (res.exitCode !== 0) {
        return {
          running: false,
          hasComposer: false,
          hasTaskMode: false,
          ...(res.stderr.trim() ? { error: res.stderr.trim() } : {}),
        }
      }
      return { running: false, hasComposer: false, hasTaskMode: false }
    } catch (err) {
      return {
        running: false,
        hasComposer: false,
        hasTaskMode: false,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  private unavailableCaps(isWin: boolean): DriverCapabilities {
    return {
      platform: 'win32',
      driverKind: 'local-windows',
      taskMode: false,
      connectedFolders: false,
      backgroundDelivery: false,
      multiAccountMode: 'single',
      maxConcurrentTasks: 4,
      supportsDynamicProxy: true,
      diagnosticError: isWin
        ? `未找到 ${this.exePath || '%LOCALAPPDATA%\\Google\\Gemini\\Gemini.exe'}`
        : '需要 Windows 环境',
    }
  }

  private async probeProfile(profileDir: string | undefined, signal?: AbortSignal, fallbackEmail?: string): Promise<DriverCapabilities> {
    const isWin = this.platform === 'win32'
    const hasExe = isWin && this.exePath !== '' && this.fileExists(this.exePath)
    if (!isWin || !hasExe) return this.unavailableCaps(isWin)

    const localMeta = this.installDir ? readLocalGeminiWinMeta(this.installDir) : {}
    const uia = await this.probeUiaState(signal, profileDir)
    const savedAuth = hasSavedGeminiAuth(profileDir, this.installDir, this.fileExists)
    const hasVisibleWindow = uia.running && uia.hasWindow !== false
    const signedIn = hasVisibleWindow
      ? Boolean(uia.hasComposer && !uia.error)
      : Boolean(savedAuth && !uia.error)
    const supportsTaskMode = hasVisibleWindow
      ? (signedIn && uia.hasTaskMode)
      : (signedIn && !uia.error)
    const detectedHint = uia.email ?? (profileDir ? fallbackEmail : localMeta.accountHint)
    const authFailureHint = (!signedIn && !uia.error)
      ? readProfileAuthFailureHint(profileDir, this.installDir)
      : undefined
    const diagnosticError = uia.error ?? authFailureHint

    return {
      platform: 'win32',
      driverKind: 'local-windows',
      taskMode: supportsTaskMode,
      connectedFolders: supportsTaskMode,
      backgroundDelivery: hasExe && !uia.error,
      multiAccountMode: 'multi-profile',
      maxConcurrentTasks: supportsTaskMode ? 15 : 4,
      supportsDynamicProxy: true,
      appRunning: uia.running,
      signedIn,
      ...(uia.desktop ? { desktop: uia.desktop } : {}),
      ...(localMeta.appVersion ? { appVersion: localMeta.appVersion } : {}),
      ...(detectedHint ? { detectedAccountHint: detectedHint } : {}),
      ...(uia.activeModel ? { activeModel: uia.activeModel } : {}),
      ...(uia.connectedFolder ? { connectedFolder: uia.connectedFolder } : {}),
      ...(diagnosticError ? { diagnosticError } : {}),
    }
  }

  /**
   * Synchronous zero-PowerShell capability snapshot read purely from disk
   * (`GEMINI_BUILD_INFO.txt` + non-empty `Config/account_config`). Lets the
   * host report accurate `signedIn` / `appVersion` on frame 0 right after boot.
   */
  readLocalProfileCaps(account?: GeminiAppAccount): DriverCapabilities {
    const isWin = this.platform === 'win32'
    const hasExe = isWin && this.exePath !== '' && this.fileExists(this.exePath)
    if (!isWin || !hasExe) return this.unavailableCaps(isWin)
    const profileDir = account?.profileDir
    const localMeta = this.installDir ? readLocalGeminiWinMeta(this.installDir) : {}
    const savedAuth = hasSavedGeminiAuth(profileDir, this.installDir, this.fileExists)
    const detectedHint = profileDir ? account?.email : localMeta.accountHint
    const authFailureHint = !savedAuth ? readProfileAuthFailureHint(profileDir, this.installDir) : undefined
    return {
      platform: 'win32',
      driverKind: 'local-windows',
      taskMode: savedAuth,
      connectedFolders: savedAuth,
      backgroundDelivery: hasExe,
      multiAccountMode: 'multi-profile',
      maxConcurrentTasks: savedAuth ? 15 : 4,
      supportsDynamicProxy: true,
      signedIn: savedAuth,
      ...(localMeta.appVersion ? { appVersion: localMeta.appVersion } : {}),
      ...(detectedHint ? { detectedAccountHint: detectedHint } : {}),
      ...(authFailureHint ? { diagnosticError: authFailureHint } : {}),
    }
  }

  async probeCapabilities(signal?: AbortSignal): Promise<DriverCapabilities> {
    return this.probeProfile(undefined, signal)
  }

  async probeAccount(account: GeminiAppAccount, signal?: AbortSignal): Promise<DriverCapabilities> {
    return this.probeProfile(account.profileDir, signal, account.email)
  }

  private requireWinExe(): void {
    if (this.platform !== 'win32') {
      throw new Error('DRIVER_UNAVAILABLE: local-windows driver requires Windows')
    }
    if (!this.exePath || !this.fileExists(this.exePath)) {
      throw new Error(`DRIVER_UNAVAILABLE: Gemini.exe not found at ${this.exePath || '%LOCALAPPDATA%\\Google\\Gemini\\Gemini.exe'}`)
    }
  }

  async launchAccount(account: GeminiAppAccount, signal?: AbortSignal): Promise<DriverCapabilities> {
    this.requireWinExe()
    await this.launchWithOptions(account, { focusWindow: true, backgroundDesktop: false, restartIfNotSignedIn: true }, signal)
    return this.probeAccount(account, signal)
  }

  async ensureRunning(signal?: AbortSignal, account?: GeminiAppAccount): Promise<void> {
    this.requireWinExe()
    const probe = await this.probeUiaState(signal, account?.profileDir)
    // Always run automated tasks on the kernel-isolated `DshGeminiBg` desktop so
    // Gemini.exe never steals foreground focus from DSH on `WinSta0\Default`.
    if (probe.running && probe.hasComposer && probe.desktop === 'background') return
    await this.launchWithOptions(
      account,
      { focusWindow: false, backgroundDesktop: true, restartOnDesktopSwitch: true },
      signal,
    )
  }

  async moveToBackground(account: GeminiAppAccount, signal?: AbortSignal): Promise<DriverCapabilities> {
    this.requireWinExe()
    await this.launchWithOptions(account, { focusWindow: false, backgroundDesktop: true, restartOnDesktopSwitch: true }, signal)
    return this.probeAccount(account, signal)
  }

  private async launchWithOptions(
    account: GeminiAppAccount | undefined,
    opts: { focusWindow: boolean; backgroundDesktop: boolean; restartOnDesktopSwitch?: boolean; restartIfNotSignedIn?: boolean },
    signal?: AbortSignal,
  ): Promise<void> {
    if (account?.profileDir && !this.fileExists(account.profileDir)) {
      mkdirSync(account.profileDir, { recursive: true })
    }
    const effectiveProxy = account?.proxyUrl?.trim() || this.resolveDefaultProxy?.()?.trim() || undefined
    const res = await this.runPowerShell(
      buildWindowsLaunchPs({
        exePath: this.launchExePath(),
        ...(account?.profileDir ? { profileDir: account.profileDir } : {}),
        ...(effectiveProxy ? { proxyUrl: effectiveProxy } : {}),
        ...(account?.proxyUrl?.trim() ? { explicitAccountProxy: true } : {}),
        ...opts,
      }),
      signal,
      50_000,
    )
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || 'DRIVER_UNAVAILABLE: failed to launch Gemini.exe')
    }
  }

  async getCurrentAccount(signal?: AbortSignal): Promise<{ email?: string; accountId?: string } | null> {
    if (this.platform !== 'win32' || !this.exePath || !this.fileExists(this.exePath)) return null
    const uia = await this.probeUiaState(signal)
    if (uia.email) return { email: uia.email }
    const localMeta = this.installDir ? readLocalGeminiWinMeta(this.installDir) : {}
    if (localMeta.email) return { email: localMeta.email }
    return null
  }

  async switchAccount(account: GeminiAppAccount, signal?: AbortSignal): Promise<void> {
    if (account.profileDir) {
      await this.ensureRunning(signal, account)
      const uia = await this.probeUiaState(signal, account.profileDir)
      const hasVisibleWindow = uia.running && uia.hasWindow !== false
      const savedAuth = hasSavedGeminiAuth(account.profileDir, this.installDir, this.fileExists)
      if ((hasVisibleWindow && !uia.hasComposer) || (!hasVisibleWindow && !savedAuth)) {
        throw new Error(
          `AUTH_REQUIRED: Gemini.exe isolated profile (${account.alias}) is not signed in yet — please sign in via the account card`,
        )
      }
      if (account.email && uia.email && uia.email.toLowerCase() !== account.email.toLowerCase()) {
        throw new Error(
          `AUTH_REQUIRED: Gemini.exe profile (${account.alias}) is signed in as ${uia.email}, expected ${account.email}`,
        )
      }
      return
    }
    if (!account.email) return
    const current = await this.getCurrentAccount(signal)
    if (!current?.email) return
    if (current.email.toLowerCase() === account.email.toLowerCase()) return
    throw new Error(
      `AUTH_REQUIRED: Gemini.exe is currently signed in as ${current.email}, expected ${account.email} (please switch account in Gemini.exe or use an isolated profile)`,
    )
  }

  private cachedWslDistro: string | null | undefined = undefined

  private async resolveWslDistroIfNeeded(rawPath: string, signal?: AbortSignal): Promise<string | undefined> {
    if (!rawPath.startsWith('/') || /^\/mnt\/[a-zA-Z](?:\/|$)/.test(rawPath)) return undefined
    if (this.cachedWslDistro !== undefined) return this.cachedWslDistro ?? undefined
    try {
      const res = await this.runCommand('wsl.exe', ['-l', '-q'], signal)
      const cleaned = res.stdout.replace(/\0/g, '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
      this.cachedWslDistro = res.exitCode === 0 && cleaned[0] ? cleaned[0] : null
    } catch (err) {
      void err
      this.cachedWslDistro = null
    }
    return this.cachedWslDistro ?? undefined
  }

  async dispatchTask(req: DispatchTaskRequest): Promise<DispatchTaskReceipt> {
    const wslDistro = await this.resolveWslDistroIfNeeded(req.spec.workdir.trim(), req.signal)
    const norm = normalizeWorkspacePathForPlatform(req.spec.workdir, 'win32', wslDistro ? { wslDistro } : {})
    const isNative = req.nativeMode === true
    const promptToSend = isNative
      ? req.promptText
      : buildHandoffInstructionPrompt(req.spec, 'win32', wslDistro ? { wslDistro } : {})
    const isFollowUp = isNative && req.isFollowUp === true

    // Always request Task mode for new handoff/native threads; probing inside an
    // existing chat thread hides the Task toggle and must never downgrade to Chat.
    const targetModel = isNative ? targetModelPickerHint(req.modelHint) : undefined
    const script = buildWindowsDispatchPs({
      promptText: promptToSend,
      ...(req.account.profileDir ? { profileDir: req.account.profileDir } : {}),
      ...(norm.workdir ? { projectDir: norm.workdir } : {}),
      preferTaskMode: !isFollowUp,
      startNewChat: !isFollowUp,
      ...(isFollowUp && req.threadTitle ? { threadTitle: req.threadTitle } : {}),
      ...(isFollowUp && req.firstUserHint ? { firstUserHint: req.firstUserHint } : {}),
      ...(targetModel ? { targetModel } : {}),
    })
    const res = await this.runPowerShell(script, req.signal)
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || 'EXECUTION_FAILED: Windows Gemini.exe dispatch failed')
    }
    let meta: {
      reusedThread?: boolean
      beforeUserCount?: number
      beforeRespCount?: number
      beforeRespId?: string
      threadTitle?: string
      firstUserHint?: string
    } = {}
    const jStart = res.stdout.indexOf('{')
    if (jStart >= 0) {
      try {
        meta = JSON.parse(res.stdout.slice(jStart)) as typeof meta
      } catch (err) {
        void err
      }
    }
    return {
      jobId: req.spec.jobId,
      startedAt: Date.now(),
      ...(typeof meta.reusedThread === 'boolean' ? { reusedThread: meta.reusedThread } : {}),
      ...(typeof meta.beforeUserCount === 'number' ? { beforeUserCount: meta.beforeUserCount } : {}),
      ...(typeof meta.beforeRespCount === 'number' ? { beforeRespCount: meta.beforeRespCount } : {}),
      ...(typeof meta.beforeRespId === 'string' && meta.beforeRespId ? { beforeRespId: meta.beforeRespId } : {}),
      ...(typeof meta.threadTitle === 'string' && meta.threadTitle ? { threadTitle: meta.threadTitle } : {}),
      ...(typeof meta.firstUserHint === 'string' && meta.firstUserHint ? { firstUserHint: meta.firstUserHint } : {}),
    }
  }

  async readUsageLimits(account: GeminiAppAccount, signal?: AbortSignal): Promise<GeminiAppUsageLimits | null> {
    if (this.platform !== 'win32') return null
    const res = await this.runPowerShell(buildWindowsUsagePs(account.profileDir), signal).catch(() => null)
    if (!res || res.exitCode !== 0) return null
    const start = res.stdout.indexOf('{')
    if (start < 0) return null
    try {
      const parsed = JSON.parse(res.stdout.slice(start)) as {
        ok?: boolean
        tier?: string
        currentPercent?: number
        currentResetText?: string
        weeklyPercent?: number
        weeklyResetText?: string
        availableModels?: unknown
      }
      if (!parsed.ok) return null
      const availableModels = Array.isArray(parsed.availableModels)
        ? parsed.availableModels.filter((m): m is string => typeof m === 'string' && m.trim() !== '')
        : undefined
      return {
        ...(parsed.tier ? { tier: parsed.tier } : {}),
        ...(typeof parsed.currentPercent === 'number' ? { currentPercent: parsed.currentPercent } : {}),
        ...(parsed.currentResetText ? { currentResetText: parsed.currentResetText } : {}),
        ...(typeof parsed.weeklyPercent === 'number' ? { weeklyPercent: parsed.weeklyPercent } : {}),
        ...(parsed.weeklyResetText ? { weeklyResetText: parsed.weeklyResetText } : {}),
        ...(availableModels && availableModels.length > 0 ? { availableModels } : {}),
        updatedAt: Date.now(),
      }
    } catch {
      return null
    }
  }

  async pollNativeTurn(req: NativeTurnPollRequest): Promise<NativeTurnSnapshot | null> {
    if (this.platform !== 'win32') return null
    const rawDir = req.workdir?.trim() ?? ''
    const wslDistro = rawDir ? await this.resolveWslDistroIfNeeded(rawDir, req.signal) : undefined
    const projectDir = rawDir
      ? normalizeWorkspacePathForPlatform(rawDir, 'win32', wslDistro ? { wslDistro } : {}).workdir
      : ''
    const script = buildWindowsReadTurnPs({
      ...(req.account.profileDir ? { profileDir: req.account.profileDir } : {}),
      prevRespCount: req.prevRespCount,
      ...(req.prevRespId ? { prevRespId: req.prevRespId } : {}),
      ...(projectDir ? { projectDir } : {}),
      expandThinking: req.expandThinking !== false,
    })
    const res = await this.runPowerShell(script, req.signal).catch(() => null)
    if (!res || res.exitCode !== 0) return null
    const start = res.stdout.indexOf('{')
    if (start < 0) return null
    try {
      const parsed = JSON.parse(res.stdout.slice(start)) as Partial<NativeTurnSnapshot>
      const phase = parsed.phase === 'completed' || parsed.phase === 'running' || parsed.phase === 'awaiting_takeover'
        ? parsed.phase
        : ''
      if (!phase) return null
      return {
        phase,
        hasNewResponse: parsed.hasNewResponse === true,
        isGenerating: parsed.isGenerating === true,
        ...(typeof parsed.respId === 'string' && parsed.respId ? { respId: parsed.respId } : {}),
        ...(typeof parsed.respCount === 'number' ? { respCount: parsed.respCount } : {}),
        ...(typeof parsed.userCount === 'number' ? { userCount: parsed.userCount } : {}),
        ...(typeof parsed.hasActionBar === 'boolean' ? { hasActionBar: parsed.hasActionBar } : {}),
        ...(typeof parsed.thinkingDone === 'boolean' ? { thinkingDone: parsed.thinkingDone } : {}),
        ...(typeof parsed.thinkingSummary === 'string' && parsed.thinkingSummary ? { thinkingSummary: parsed.thinkingSummary } : {}),
        ...(Array.isArray(parsed.thinkingSteps)
          ? { thinkingSteps: parsed.thinkingSteps.filter((s): s is string => typeof s === 'string' && s.trim() !== '') }
          : {}),
        ...(typeof parsed.responseText === 'string' ? { responseText: parsed.responseText } : {}),
        ...(typeof parsed.threadTitle === 'string' && parsed.threadTitle ? { threadTitle: parsed.threadTitle } : {}),
        ...(parsed.autoAllowed === true ? { autoAllowed: true } : {}),
        ...(typeof parsed.message === 'string' && parsed.message ? { message: parsed.message } : {}),
        ...(typeof parsed.takeoverReason === 'string' && parsed.takeoverReason ? { takeoverReason: parsed.takeoverReason } : {}),
      }
    } catch {
      return null
    }
  }

  async focusForTakeover(jobId: string, account?: GeminiAppAccount): Promise<boolean> {
    if (this.platform !== 'win32' || !jobId) return false
    const res = await this.runPowerShell(buildWindowsFocusPs(account?.profileDir)).catch(() => null)
    if (res && res.exitCode === 0 && res.stdout.includes('"ok":true')) return true
    if (!this.exePath || !this.fileExists(this.exePath)) return false
    try {
      await this.launchWithOptions(account, { focusWindow: true, backgroundDesktop: false, restartOnDesktopSwitch: true })
      return true
    } catch (err) {
      void err
      return false
    }
  }

  async pollStatus(
    _jobId: string,
    signal?: AbortSignal,
    account?: GeminiAppAccount,
    workdir?: string,
  ): Promise<HandoffProgressEvent | null> {
    if (this.platform !== 'win32') return null
    const rawDir = workdir?.trim() ?? ''
    const wslDistro = rawDir ? await this.resolveWslDistroIfNeeded(rawDir, signal) : undefined
    const projectDir = rawDir
      ? normalizeWorkspacePathForPlatform(rawDir, 'win32', wslDistro ? { wslDistro } : {}).workdir
      : ''
    const res = await this.runPowerShell(buildWindowsPollStatusPs(account?.profileDir, projectDir), signal).catch(() => null)
    if (!res || res.exitCode !== 0) return null
    const start = res.stdout.indexOf('{')
    if (start < 0) return null
    try {
      const parsed = JSON.parse(res.stdout.slice(start)) as {
        phase?: string
        message?: string
        takeoverReason?: string
      }
      if (parsed.phase === 'running') {
        return { ts: Date.now(), phase: 'running', ...(parsed.message ? { message: parsed.message } : {}) }
      }
      if (parsed.phase !== 'awaiting_takeover') return null
      return {
        ts: Date.now(),
        phase: 'awaiting_takeover',
        ...(parsed.takeoverReason ? { takeoverReason: parsed.takeoverReason } : {}),
      }
    } catch {
      return null
    }
  }

  async cancelTask(jobId: string, account?: GeminiAppAccount): Promise<void> {
    if (this.platform !== 'win32' || !jobId) return
    await this.runPowerShell(buildWindowsCancelPs(account?.profileDir)).catch(() => undefined)
  }
}
