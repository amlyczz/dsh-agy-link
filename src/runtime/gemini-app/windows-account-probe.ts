// Windows local Gemini.exe metadata & PowerShell UI Automation script builders.
// Reads ONLY non-secret local state (app version from GEMINI_BUILD_INFO.txt,
// non-secret settings/log hints) and delegates live UIA operations to the
// kernel-isolated Win32 desktop helper (`DshWinDesktop` in windows-desktop-ps.ts).

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CS_BG_DESKTOP_SOURCE, WINDOWS_BG_DESKTOP_NAME } from './windows-desktop-ps.ts'

const DESKTOP_HELPER_HASH = createHash('sha256').update(CS_BG_DESKTOP_SOURCE).digest('hex').slice(0, 12)

/** Content-addressed precompiled .NET assembly path for `DshWinDesktop`. */
export function desktopHelperDllPath(baseDir = tmpdir()): string {
  return join(baseDir, 'dsh-agy-win-uia', `DshWinDesktop-${DESKTOP_HELPER_HASH}.dll`)
}

export interface WindowsLocalAppMeta {
  readonly appVersion?: string
  readonly email?: string
  readonly accountHint?: string
}

export interface WindowsUiaProbeResult {
  readonly running: boolean
  readonly hasWindow?: boolean
  readonly desktop?: 'background' | 'default'
  readonly hasComposer: boolean
  readonly hasTaskMode: boolean
  readonly windowTitle?: string
  readonly activeModel?: string
  readonly email?: string
  readonly connectedFolder?: string
  readonly error?: string
}

/** Encode a PowerShell script as UTF-16LE Base64 for `-EncodedCommand`. */
export function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64')
}

function psSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

function compareSemverDesc(a: string, b: string): number {
  const pa = a.split('.').map((n) => Number.parseInt(n, 10) || 0)
  const pb = b.split('.').map((n) => Number.parseInt(n, 10) || 0)
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

/**
 * Resolve the newest versioned Electron binary `<installDir>/app-<ver>/Gemini.exe`.
 * The top-level Squirrel stub drops `--user-data-dir`, whereas the versioned
 * Electron binary honors `--user-data-dir` for true multi-account isolation.
 */
export function resolveVersionedGeminiExe(
  installDir: string | undefined,
  fallbackExePath: string,
  fileExists: (path: string) => boolean = existsSync,
): string {
  if (!installDir) return fallbackExePath
  let readErr: string | undefined
  try {
    if (fileExists(installDir)) {
      const appDirs = readdirSync(installDir)
        .filter((d) => /^app-\d+(?:\.\d+)*$/.test(d))
        .sort((a, b) => compareSemverDesc(a.slice(4), b.slice(4)))
      for (const dir of appDirs) {
        const candidate = join(installDir, dir, 'Gemini.exe')
        if (fileExists(candidate)) return candidate
      }
    }
  } catch (err) {
    readErr = err instanceof Error ? err.message : String(err)
  }
  void readErr
  return fallbackExePath
}

/**
 * Inspect non-secret local Windows Gemini installation state:
 * - `<installDir>/app-<ver>/GEMINI_BUILD_INFO.txt` -> `version=<ver>`
 * - `<installDir>/logs/gemini.log` -> literal email or redacted hint if logged
 */
export function readLocalGeminiWinMeta(installDir: string): WindowsLocalAppMeta {
  if (!installDir) return {}
  let appVersion: string | undefined
  let email: string | undefined
  let accountHint: string | undefined
  let readError: string | undefined

  try {
    if (existsSync(installDir)) {
      const appDirs = readdirSync(installDir)
        .filter((d) => /^app-\d+(?:\.\d+)*$/.test(d))
        .sort((a, b) => compareSemverDesc(a.slice(4), b.slice(4)))
      for (const dir of appDirs) {
        const infoPath = join(installDir, dir, 'GEMINI_BUILD_INFO.txt')
        if (existsSync(infoPath)) {
          const raw = readFileSync(infoPath, 'utf8')
          const m = raw.match(/^\s*version\s*=\s*([^\r\n]+)/m)
          if (m?.[1]?.trim()) {
            appVersion = m[1].trim()
            break
          }
        }
        appVersion = dir.slice(4)
        break
      }
    }
  } catch (err) {
    readError = err instanceof Error ? err.message : String(err)
  }

  try {
    const logPath = join(installDir, 'logs', 'gemini.log')
    if (existsSync(logPath)) {
      const raw = readFileSync(logPath, 'utf8')
      const tail = raw.length > 32_768 ? raw.slice(-32_768) : raw
      if (!appVersion) {
        const vm = tail.match(/Starting Gemini v(\d+(?:\.\d+)+)/)
        if (vm?.[1]) appVersion = vm[1]
      }
      const em = tail.match(/account[:=]\s*([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/)
      if (em?.[1]) {
        email = em[1]
        accountHint = em[1]
      }
    }
  } catch (err) {
    readError = readError ?? (err instanceof Error ? err.message : String(err))
  }
  void readError

  return {
    ...(appVersion ? { appVersion } : {}),
    ...(email ? { email } : {}),
    ...(accountHint ? { accountHint } : {}),
  }
}

/** Resolve per-profile isolated LOCALAPPDATA path so Gemini v1.29+ argoLib auth & logs stay isolated. */
export function isolatedLocalAppDataDir(profileDir: string): string {
  return join(profileDir, 'localappdata')
}

/**
 * Check whether the target Windows Gemini profile (or default install) already
 * has a persisted native v1.29+ `Config/account_config` file from a completed login.
 */
export function hasSavedGeminiAuth(
  profileDir: string | undefined,
  installDir: string | undefined,
  fileExists: (path: string) => boolean = existsSync,
): boolean {
  const cfgPath = profileDir
    ? join(isolatedLocalAppDataDir(profileDir), 'Google', 'Gemini', 'Config', 'account_config')
    : (installDir ? join(installDir, 'Config', 'account_config') : undefined)
  if (!cfgPath) return false
  try {
    if (!fileExists(cfgPath)) return false
    if (fileExists === existsSync) return statSync(cfgPath).size > 0
    return true
  } catch (err) {
    void err
    return false
  }
}

/**
 * Inspect a profile's (or default install's) `gemini.log` for a recent failed OAuth
 * token exchange (e.g. libcurl timeout when proxy is unreachable).
 */
export function readProfileAuthFailureHint(
  profileDir: string | undefined,
  installDir?: string,
): string | undefined {
  const logPath = profileDir
    ? join(isolatedLocalAppDataDir(profileDir), 'Google', 'Gemini', 'logs', 'gemini.log')
    : (installDir ? join(installDir, 'logs', 'gemini.log') : undefined)
  if (!logPath) return undefined
  let readErr: string | undefined
  try {
    if (!existsSync(logPath)) return undefined
    const raw = readFileSync(logPath, 'utf8')
    const tail = raw.length > 32_768 ? raw.slice(-32_768) : raw
    const lastStart = Math.max(tail.lastIndexOf('StartNewOAuth'), tail.lastIndexOf('restartOAuthForActiveAccount'))
    if (lastStart < 0) return undefined
    const slice = tail.slice(lastStart)
    if (slice.includes('SIGNIN_STATUS_SIGNED_IN')) return undefined
    if (slice.includes('TIMEOUT_EXCEEDED') || slice.includes('Failed to exchange auth code')) {
      return 'OAuth 令牌交换超时，请检查代理后重新点击「启动登录」'
    }
    if (slice.includes('oauth_failed')) {
      return 'OAuth 登录未完成，请重新点击「启动登录」'
    }
  } catch (err) {
    readErr = err instanceof Error ? err.message : String(err)
  }
  void readErr
  return undefined
}

const PS_DESKTOP_PRELUDE = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
if (-not ('DshWinDesktop' -as [type])) {
  $__dll = ${psSingleQuote(desktopHelperDllPath())}
  if (-not (Test-Path -LiteralPath $__dll)) {
    $__dir = [System.IO.Path]::GetDirectoryName($__dll)
    New-Item -ItemType Directory -Path $__dir -Force | Out-Null
    $__tmp = $__dll + '.' + $PID + '.tmp'
    Add-Type -OutputAssembly $__tmp -OutputType Library -ReferencedAssemblies UIAutomationClient, UIAutomationTypes -TypeDefinition @'
${CS_BG_DESKTOP_SOURCE}
'@
    try { Move-Item -LiteralPath $__tmp -Destination $__dll -Force -ErrorAction Stop } catch { Remove-Item -LiteralPath $__tmp -Force -ErrorAction SilentlyContinue }
  }
  Add-Type -Path $__dll
}
function Normalize-WinPath([string]$Path) {
  if ([string]::IsNullOrWhiteSpace($Path)) { return '' }
  return $Path.Trim().Trim('"').Replace('/', '\\').TrimEnd('\\').ToLowerInvariant()
}
function Extract-UserDataDir([string]$CmdLine) {
  if ([string]::IsNullOrWhiteSpace($CmdLine)) { return '' }
  if ($CmdLine -match '--user-data-dir=(?:"([^"]+)"|(\\S+))') {
    if ($Matches[1]) { return (Normalize-WinPath $Matches[1]) }
    if ($Matches[2]) { return (Normalize-WinPath $Matches[2]) }
  }
  return ''
}
function Get-GeminiMainPids([string]$ProfileDir) {
  $want = Normalize-WinPath $ProfileDir
  $defaultDir = Normalize-WinPath (Join-Path $env:APPDATA 'Gemini')
  $wmi = @(Get-CimInstance Win32_Process -Filter "Name='Gemini.exe'" -ErrorAction SilentlyContinue)
  $pids = @()
  foreach ($p in $wmi) {
    $cmd = [string]$p.CommandLine
    if ($cmd -match '--type=') { continue }
    $udd = Extract-UserDataDir $cmd
    if ($want) {
      if ($udd -eq $want) { $pids += [int]$p.ProcessId }
    } else {
      if (-not $udd -or $udd -eq $defaultDir) { $pids += [int]$p.ProcessId }
    }
  }
  return $pids
}
function Stop-ProfileGemini([string]$ProfileDir) {
  $wantNorm = Normalize-WinPath $ProfileDir
  $defaultDir = Normalize-WinPath (Join-Path $env:APPDATA 'Gemini')
  $wmiKill = @(Get-CimInstance Win32_Process -Filter "Name='Gemini.exe'" -ErrorAction SilentlyContinue)
  foreach ($kp in $wmiKill) {
    $udd = Extract-UserDataDir ([string]$kp.CommandLine)
    $match = if ($wantNorm) { $udd -eq $wantNorm } else { (-not $udd -or $udd -eq $defaultDir) }
    if ($match) { Stop-Process -Id $kp.ProcessId -Force -ErrorAction SilentlyContinue }
  }
  Start-Sleep -Milliseconds 600
}
`.trim()

const PS_PROXY_HELPER = `
function Resolve-EffectiveProxy([string]$Preferred) {
  if (-not [string]::IsNullOrWhiteSpace($Preferred)) { return $Preferred.Trim() }
  try {
    $inet = Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings' -ErrorAction SilentlyContinue
    if ($null -ne $inet -and $inet.ProxyEnable -eq 1 -and -not [string]::IsNullOrWhiteSpace([string]$inet.ProxyServer)) {
      $raw = ([string]$inet.ProxyServer).Trim()
      if ($raw -match 'https=([^;\\s]+)') { $raw = $Matches[1] }
      elseif ($raw -match 'http=([^;\\s]+)') { $raw = $Matches[1] }
      if ($raw -notmatch '^[a-zA-Z][a-zA-Z0-9+.-]*://') { $raw = 'http://' + $raw }
      return $raw
    }
  } catch { $null = $_ }
  return ''
}
`.trim()

/** Build PowerShell script that probes one Gemini.exe instance on either `DshGeminiBg` or `Default`. */
export function buildWindowsProbePs(profileDir?: string): string {
  const profLit = psSingleQuote(profileDir ?? '')
  return `
${PS_DESKTOP_PRELUDE}
[int[]]$pids = @(Get-GeminiMainPids ${profLit})
[DshWinDesktop]::ProbeJson($pids, '${WINDOWS_BG_DESKTOP_NAME}')
`.trim()
}

/**
 * Build PowerShell script that launches Gemini.exe for a specific profile:
 * - `backgroundDesktop: true` (default when `!focusWindow`): spawns into the
 *   kernel-isolated Win32 desktop `WinSta0\DshGeminiBg` (zero focus steal ever).
 * - `focusWindow: true`: ensures the window is on `WinSta0\Default` and focused
 *   (restarting out of `DshGeminiBg` if needed, preserving exact profile state).
 */
export function buildWindowsLaunchPs(opts: {
  readonly exePath: string
  readonly profileDir?: string
  readonly proxyUrl?: string
  readonly explicitAccountProxy?: boolean
  readonly focusWindow?: boolean
  readonly backgroundDesktop?: boolean
  readonly restartOnDesktopSwitch?: boolean
  readonly restartIfNotSignedIn?: boolean
}): string {
  const exeLit = psSingleQuote(opts.exePath)
  const profLit = psSingleQuote(opts.profileDir ?? '')
  const ladLit = psSingleQuote(opts.profileDir ? isolatedLocalAppDataDir(opts.profileDir) : '')
  const proxyLit = psSingleQuote(opts.proxyUrl ?? '')
  const enableProxyResolver = opts.explicitAccountProxy === true ? 'false' : 'true'
  const focus = opts.focusWindow === true
  const useBgDesk = opts.backgroundDesktop !== undefined ? opts.backgroundDesktop : !focus
  const restartSwitch = opts.restartOnDesktopSwitch === true ? '$true' : '$false'
  const restartUnsigned = opts.restartIfNotSignedIn === true ? '$true' : '$false'
  return `
${PS_DESKTOP_PRELUDE}
${PS_PROXY_HELPER}
$targetProfile = ${profLit}
$targetLocalAppData = ${ladLit}
$proxyVal = Resolve-EffectiveProxy ${proxyLit}
$wantBg = ${useBgDesk ? '$true' : '$false'}
$focus = ${focus ? '$true' : '$false'}
[int[]]$pids = @(Get-GeminiMainPids $targetProfile)
$probe = if ($pids.Count -gt 0) { ([DshWinDesktop]::ProbeJson($pids, '${WINDOWS_BG_DESKTOP_NAME}') | ConvertFrom-Json) } else { $null }
if ($null -ne $probe -and $probe.hasWindow) {
  $curBg = ($probe.desktop -eq 'background')
  if (${restartSwitch} -and ($curBg -ne $wantBg)) {
    Stop-ProfileGemini $targetProfile; $pids = @(); $probe = $null
  } elseif ($focus -and $curBg) {
    Stop-ProfileGemini $targetProfile; $pids = @(); $probe = $null
  } elseif (${restartUnsigned} -and (-not $probe.hasComposer)) {
    Stop-ProfileGemini $targetProfile; $pids = @(); $probe = $null
  }
}
$launchedPid = 0
if ($pids.Count -eq 0 -or $null -eq $probe -or (-not $probe.hasWindow)) {
  if ($pids.Count -gt 0) { Stop-ProfileGemini $targetProfile }
  $argStr = ''
  if ($targetProfile) {
    New-Item -ItemType Directory -Path $targetProfile -Force | Out-Null
    $argStr = '--user-data-dir="' + $targetProfile + '"'
  }
  $effectiveLad = if ($targetLocalAppData) { $targetLocalAppData } else { $env:LOCALAPPDATA }
  if ($effectiveLad) {
    $cfgDir = Join-Path $effectiveLad 'Google\\Gemini\\Config'
    New-Item -ItemType Directory -Path $cfgDir -Force | Out-Null
    [System.IO.File]::WriteAllText((Join-Path $cfgDir 'sys_preferences.json'), '{"EnableProxyResolver":${enableProxyResolver}}', (New-Object System.Text.UTF8Encoding($false)))
  }
  $prevLad = $env:LOCALAPPDATA; $prevHttp = $env:HTTP_PROXY; $prevHttps = $env:HTTPS_PROXY; $prevAll = $env:ALL_PROXY; $prevNoProxy = $env:NO_PROXY
  try {
    if ($targetLocalAppData) { $env:LOCALAPPDATA = $targetLocalAppData }
    if ($proxyVal) {
      $env:HTTP_PROXY = $proxyVal; $env:HTTPS_PROXY = $proxyVal; $env:ALL_PROXY = $proxyVal; $env:NO_PROXY = '127.0.0.1,localhost,::1'
    }
    if ($wantBg) {
      $cwd = [System.IO.Path]::GetDirectoryName(${exeLit})
      $launchedPid = [DshWinDesktop]::SpawnOnDesktop(${exeLit}, $argStr, $cwd, '${WINDOWS_BG_DESKTOP_NAME}', 12000)
    } else {
      $winStyle = if ($focus) { 'Normal' } else { 'Minimized' }
      if ($argStr) { $sp = Start-Process -FilePath ${exeLit} -ArgumentList $argStr -WindowStyle $winStyle -PassThru }
      else { $sp = Start-Process -FilePath ${exeLit} -WindowStyle $winStyle -PassThru }
      if ($null -ne $sp) { $launchedPid = $sp.Id }
    }
  } finally {
    $env:LOCALAPPDATA = $prevLad; $env:HTTP_PROXY = $prevHttp; $env:HTTPS_PROXY = $prevHttps; $env:ALL_PROXY = $prevAll; $env:NO_PROXY = $prevNoProxy
  }
  for ($i = 0; $i -lt 35; $i++) {
    [int[]]$pids = @(Get-GeminiMainPids $targetProfile)
    if ($pids.Count -gt 0) {
      $probe = ([DshWinDesktop]::ProbeJson($pids, '${WINDOWS_BG_DESKTOP_NAME}') | ConvertFrom-Json)
      if ($probe.hasWindow) { break }
    }
    Start-Sleep -Milliseconds 300
  }
  if ($wantBg -and $null -ne $probe -and $probe.hasWindow -and (-not $probe.hasComposer)) {
    for ($c = 0; $c -lt 20; $c++) {
      Start-Sleep -Milliseconds 300
      $probe = ([DshWinDesktop]::ProbeJson($pids, '${WINDOWS_BG_DESKTOP_NAME}') | ConvertFrom-Json)
      if ($probe.hasComposer) { break }
    }
  }
}
if ($pids.Count -eq 0 -or $null -eq $probe -or (-not $probe.hasWindow)) { Write-Error 'DRIVER_UNAVAILABLE: Gemini.exe window did not appear'; exit 1 }
if ($focus) { $null = [DshWinDesktop]::FocusJson($pids) }
@{ ok = $true; pid = $pids[0]; desktop = $(if ($wantBg) { 'background' } else { 'default' }) } | ConvertTo-Json -Compress
`.trim()
}

/**
 * Build PowerShell script that dispatches a task via pure-C# UIA on either
 * `DshGeminiBg` (true zero focus steal + safe isolated `#32770` folder binding)
 * or `Default` (never pops `#32770` dialogs).
 */
export function buildWindowsDispatchPs(opts: {
  readonly promptText: string
  readonly profileDir?: string
  readonly projectDir?: string
  readonly allowFolderDialog?: boolean
  readonly preferTaskMode?: boolean
  readonly startNewChat?: boolean
  readonly threadTitle?: string
  readonly firstUserHint?: string
  readonly targetModel?: string
}): string {
  const promptB64 = Buffer.from(opts.promptText, 'utf8').toString('base64')
  const projB64 = Buffer.from(opts.projectDir ?? '', 'utf8').toString('base64')
  const titleB64 = Buffer.from(opts.threadTitle ?? '', 'utf8').toString('base64')
  const hintB64 = Buffer.from(opts.firstUserHint ?? '', 'utf8').toString('base64')
  const modelB64 = Buffer.from(opts.targetModel ?? '', 'utf8').toString('base64')
  const profLit = psSingleQuote(opts.profileDir ?? '')
  const allowBgDialog = opts.allowFolderDialog !== false ? '$true' : '$false'
  const newChat = opts.startNewChat !== false ? '$true' : '$false'
  const wantTask = opts.preferTaskMode !== false ? '$true' : '$false'
  const useExtended = Boolean(opts.threadTitle || opts.firstUserHint || opts.targetModel)
  const callExpr = useExtended
    ? `[DshWinDesktop]::DispatchJsonEx($pids, '${WINDOWS_BG_DESKTOP_NAME}', $prompt, $proj, ${newChat}, ${wantTask}, ${allowBgDialog}, $title, $fhint, $tmodel)`
    : `[DshWinDesktop]::DispatchJson($pids, '${WINDOWS_BG_DESKTOP_NAME}', $prompt, $proj, ${newChat}, ${wantTask}, ${allowBgDialog})`
  const extraLines = useExtended
    ? `\n$title = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${titleB64}'))\n$fhint = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${hintB64}'))\n$tmodel = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${modelB64}'))`
    : ''
  return `
${PS_DESKTOP_PRELUDE}
[int[]]$pids = @(Get-GeminiMainPids ${profLit})
if ($pids.Count -eq 0) { Write-Error 'DRIVER_UNAVAILABLE: Gemini.exe is not running'; exit 1 }
$prompt = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${promptB64}'))
$proj = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${projB64}'))${extraLines}
$res = ${callExpr}
$parsed = $res | ConvertFrom-Json
if (-not $parsed.ok) { Write-Error ([string]$parsed.error); exit 1 }
$res
`.trim()
}

/** Build PowerShell script that reads Settings -> Usage limits once and restores the UI. */
export function buildWindowsUsagePs(profileDir?: string): string {
  const profLit = psSingleQuote(profileDir ?? '')
  return `
${PS_DESKTOP_PRELUDE}
[int[]]$pids = @(Get-GeminiMainPids ${profLit})
[DshWinDesktop]::ReadUsageJson($pids, '${WINDOWS_BG_DESKTOP_NAME}')
`.trim()
}

/** Build PowerShell script that reads native thinking summary, step activities, response Markdown, and completion state. */
export function buildWindowsReadTurnPs(opts: {
  readonly profileDir?: string
  readonly prevRespCount: number
  readonly prevRespId?: string
  readonly projectDir?: string
  readonly expandThinking?: boolean
}): string {
  const profLit = psSingleQuote(opts.profileDir ?? '')
  const prevIdB64 = Buffer.from(opts.prevRespId ?? '', 'utf8').toString('base64')
  const projB64 = Buffer.from(opts.projectDir ?? '', 'utf8').toString('base64')
  const expand = opts.expandThinking !== false ? '$true' : '$false'
  const prevCount = Math.trunc(opts.prevRespCount)
  return `
${PS_DESKTOP_PRELUDE}
[int[]]$pids = @(Get-GeminiMainPids ${profLit})
$prevId = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${prevIdB64}'))
$proj = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${projB64}'))
[DshWinDesktop]::ReadTurnJson($pids, '${WINDOWS_BG_DESKTOP_NAME}', ${prevCount}, $prevId, $proj, ${expand})
`.trim()
}

/** Build PowerShell script that focuses a visible window on `WinSta0\Default`. */
export function buildWindowsFocusPs(profileDir?: string): string {
  const profLit = psSingleQuote(profileDir ?? '')
  return `
${PS_DESKTOP_PRELUDE}
[int[]]$pids = @(Get-GeminiMainPids ${profLit})
[DshWinDesktop]::FocusJson($pids)
`.trim()
}

/** Build PowerShell script that auto-approves exact-workspace folder Allow cards or reports takeover. */
export function buildWindowsPollStatusPs(profileDir?: string, projectDir?: string): string {
  const profLit = psSingleQuote(profileDir ?? '')
  const projB64 = Buffer.from(projectDir ?? '', 'utf8').toString('base64')
  return `
${PS_DESKTOP_PRELUDE}
[int[]]$pids = @(Get-GeminiMainPids ${profLit})
$proj = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${projB64}'))
[DshWinDesktop]::PollStatusJson($pids, '${WINDOWS_BG_DESKTOP_NAME}', $proj)
`.trim()
}

/** Build PowerShell script that clicks Stop in the target Gemini.exe instance on either desktop. */
export function buildWindowsCancelPs(profileDir?: string): string {
  const profLit = psSingleQuote(profileDir ?? '')
  return `
${PS_DESKTOP_PRELUDE}
[int[]]$pids = @(Get-GeminiMainPids ${profLit})
[DshWinDesktop]::CancelJson($pids, '${WINDOWS_BG_DESKTOP_NAME}')
`.trim()
}
