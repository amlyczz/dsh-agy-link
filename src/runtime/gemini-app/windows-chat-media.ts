// Windows Gemini.exe Chat-mode UIA media/research helpers and per-profile
// Chromium download isolation (`Default/Preferences` -> `download.default_directory`,
// `prompt_for_download: false`) so parallel profiles never collide in ~/Downloads
// or stall on `#32770` Save As dialogs.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { GeminiAppChatTool } from '../../common/gemini-app-types.ts'
import type { ChatMediaPollSnapshot, NativeTurnSnapshot } from './driver.ts'
import { desktopHelperDllPath } from './windows-account-probe.ts'
import { WINDOWS_BG_DESKTOP_NAME } from './windows-desktop-ps.ts'

const WIN_TOOL_PATTERNS: Readonly<Record<Exclude<GeminiAppChatTool, 'none'>, string>> = {
  image: 'Create images|Imagen|制作图片|生成图片',
  video: 'Create videos|Veo|制作视频|生成视频',
  music: 'Create music|Lyria|创作音乐|生成音乐',
  deep_research: 'Deep Research|深入研究|深度研究',
  canvas: 'Canvas|画布',
  guided_learning: 'Guided Learning|引导式学习',
}

const WIN_DOWNLOAD_PATTERNS: Readonly<Record<GeminiAppChatTool, string>> = {
  none: 'Download|Save|下载|保存',
  image: 'Download full size|Download image|Save image|下载原图|下载图片|保存图片|Download',
  video: 'Download video|Save video|Save GIF|下载视频|保存视频|Download',
  music: 'Download audio|Download track|下载音频|下载音乐|Download',
  deep_research: 'Export to Docs|Copy|Download|导出|复制',
  canvas: 'Download|Export|下载|导出',
  guided_learning: 'Copy|复制',
}

function psSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

/**
 * Configure Chromium `Default/Preferences` for an isolated Windows Gemini.exe
 * profile so media downloads write silently into `downloadDir` without popping
 * `#32770` Save As dialogs or colliding with sibling profiles.
 */
export function ensureWindowsIsolatedDownloadPrefs(profileDir: string, downloadDir: string): string {
  mkdirSync(downloadDir, { recursive: true })
  const defaultDir = join(profileDir, 'Default')
  mkdirSync(defaultDir, { recursive: true })
  const prefsPath = join(defaultDir, 'Preferences')
  let prefs: Record<string, unknown> = {}
  if (existsSync(prefsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(prefsPath, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        prefs = parsed as Record<string, unknown>
      }
    } catch (err) {
      void err
    }
  }
  const curDownload = (prefs.download && typeof prefs.download === 'object' && !Array.isArray(prefs.download))
    ? (prefs.download as Record<string, unknown>)
    : {}
  const curSave = (prefs.savefile && typeof prefs.savefile === 'object' && !Array.isArray(prefs.savefile))
    ? (prefs.savefile as Record<string, unknown>)
    : {}
  prefs.download = {
    ...curDownload,
    default_directory: downloadDir,
    prompt_for_download: false,
    directory_upgrade: true,
  }
  prefs.savefile = {
    ...curSave,
    default_directory: downloadDir,
  }
  writeFileSync(prefsPath, JSON.stringify(prefs, null, 2) + '\n', 'utf8')
  return downloadDir
}

const PS_CHAT_PRELUDE = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
if (-not ('DshWinDesktop' -as [type])) {
  $__dll = ${psSingleQuote(desktopHelperDllPath())}
  if (Test-Path -LiteralPath $__dll) { Add-Type -Path $__dll }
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
    if ($want) { if ($udd -eq $want) { $pids += [int]$p.ProcessId } }
    else { if (-not $udd -or $udd -eq $defaultDir) { $pids += [int]$p.ProcessId } }
  }
  return $pids
}
function Find-UiaMatch($Root, [string[]]$Types, [string]$Pattern) {
  $all = $Root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  $rx = [regex]::new($Pattern, [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
  foreach ($el in $all) {
    try {
      $ct = $el.Current.ControlType.ProgrammaticName.Replace('ControlType.', '')
      if ($Types -notcontains $ct) { continue }
      $nm = ($el.Current.Name -replace '\\s+', ' ').Trim()
      if ($rx.IsMatch($nm)) { return $el }
    } catch { $null = $_ }
  }
  return $null
}
function Invoke-Uia($El) {
  if ($null -eq $El) { return $false }
  try {
    $inv = $El.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    $inv.Invoke(); return $true
  } catch { $null = $_ }
  try {
    $tog = $El.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
    $tog.Toggle(); return $true
  } catch { $null = $_ }
  return $false
}
`.trim()

/** Build PowerShell script that opens a Chat turn, selects a Chat tool chip, and submits the prompt. */
export function buildWindowsChatMediaDispatchPs(opts: {
  readonly promptText: string
  readonly chatTool: GeminiAppChatTool
  readonly profileDir?: string
  readonly targetModel?: string
  readonly startNewChat?: boolean
}): string {
  const promptB64 = Buffer.from(opts.promptText, 'utf8').toString('base64')
  const toolPat = opts.chatTool !== 'none' ? WIN_TOOL_PATTERNS[opts.chatTool] : ''
  const profLit = psSingleQuote(opts.profileDir ?? '')
  const newChat = opts.startNewChat !== false ? '$true' : '$false'
  return `
${PS_CHAT_PRELUDE}
[int[]]$pids = @(Get-GeminiMainPids ${profLit})
if ($pids.Count -eq 0) { Write-Error 'DRIVER_UNAVAILABLE: Gemini.exe is not running'; exit 1 }
$isBg = $false; $hDesk = [IntPtr]::Zero
$hwnd = [DshWinDesktop]::LocateWindow($pids, '${WINDOWS_BG_DESKTOP_NAME}', [ref]$isBg, [ref]$hDesk)
if ($hwnd -eq [IntPtr]::Zero) { Write-Error 'DRIVER_UNAVAILABLE: Gemini.exe window not found'; exit 1 }
$prompt = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${promptB64}'))
$root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
if (${newChat}) {
  $nb = Find-UiaMatch $root @('Hyperlink','Button') '^(New chat|发起新对话|新对话)$'
  if (Invoke-Uia $nb) { Start-Sleep -Milliseconds 450 }
}
$taskBtn = Find-UiaMatch $root @('Button','ToggleButton') '^(Task|任务)$'
if ($null -ne $taskBtn) {
  try {
    $tg = $taskBtn.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
    if ($tg.Current.ToggleState -eq [System.Windows.Automation.ToggleState]::On) { $tg.Toggle(); Start-Sleep -Milliseconds 300 }
  } catch { $null = $_ }
}
$toolPat = ${psSingleQuote(toolPat)}
if ($toolPat) {
  $chip = Find-UiaMatch $root @('Button','MenuItem','RadioButton','ListItem') $toolPat
  if ($null -eq $chip) {
    $toolsMenu = Find-UiaMatch $root @('Button') '^(Tools|工具|Add files|添加文件和工具)'
    if (Invoke-Uia $toolsMenu) {
      Start-Sleep -Milliseconds 300
      $chip = Find-UiaMatch $root @('Button','MenuItem','RadioButton','ListItem') $toolPat
    }
  }
  if ($null -eq $chip -or (-not (Invoke-Uia $chip))) { Write-Error ('UI_SELECTOR_DRIFT: Gemini.exe Chat tool not found (' + $toolPat + ')'); exit 1 }
  Start-Sleep -Milliseconds 300
}
$composer = Find-UiaMatch $root @('Edit') 'prompt|Gemini|Describe|What do you want|输入提示|描述'
if ($null -eq $composer) { Write-Error 'UI_SELECTOR_DRIFT: Gemini.exe composer not found'; exit 1 }
$vp = $composer.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
$vp.SetValue($prompt)
Start-Sleep -Milliseconds 250
$sendBtn = Find-UiaMatch $root @('Button') '^(Send message|Send|Submit|发送|提交)$'
if ($null -eq $sendBtn -or (-not (Invoke-Uia $sendBtn))) { Write-Error 'UI_SELECTOR_DRIFT: Gemini.exe send button not found'; exit 1 }
if ($hDesk -ne [IntPtr]::Zero) { $null = [DshWinDesktop]::CloseDesktop($hDesk) }
@{ ok = $true } | ConvertTo-Json -Compress
`.trim()
}

/** Build PowerShell script that polls Chat media/research progress, auto-confirms Research, and triggers Download. */
export function buildWindowsChatMediaPollPs(opts: {
  readonly chatTool: GeminiAppChatTool
  readonly profileDir?: string
  readonly autoConfirmResearch?: boolean
  readonly triggerDownload?: boolean
}): string {
  const profLit = psSingleQuote(opts.profileDir ?? '')
  const dlPat = WIN_DOWNLOAD_PATTERNS[opts.chatTool]
  const autoConfirm = opts.autoConfirmResearch === true ? '$true' : '$false'
  const triggerDl = opts.triggerDownload === true ? '$true' : '$false'
  const isResearch = opts.chatTool === 'deep_research' ? '$true' : '$false'
  return `
${PS_CHAT_PRELUDE}
[int[]]$pids = @(Get-GeminiMainPids ${profLit})
if ($pids.Count -eq 0) { @{ phase = ''; isGenerating = $false } | ConvertTo-Json -Compress; exit 0 }
$isBg = $false; $hDesk = [IntPtr]::Zero
$hwnd = [DshWinDesktop]::LocateWindow($pids, '${WINDOWS_BG_DESKTOP_NAME}', [ref]$isBg, [ref]$hDesk)
if ($hwnd -eq [IntPtr]::Zero) { @{ phase = ''; isGenerating = $false } | ConvertTo-Json -Compress; exit 0 }
$root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
$stopBtn = Find-UiaMatch $root @('Button') '^(Stop|Stop response|Stop generating|停止)$'
$isGenerating = ($null -ne $stopBtn)
$quotaEl = Find-UiaMatch $root @('Text','Document') 'reached your video generation limit|Out of images|usage limit reached|达到.*上限|额度已用完'
$quotaMsg = if ($null -ne $quotaEl) { [string]$quotaEl.Current.Name } else { '' }
$researchConfirmed = $false
if (${autoConfirm}) {
  $startBtn = Find-UiaMatch $root @('Button') '^(Start research|开始研究)$'
  if ($null -ne $startBtn -and (Invoke-Uia $startBtn)) { $researchConfirmed = $true; $isGenerating = $true }
}
$dlBtn = Find-UiaMatch $root @('Button','Hyperlink','MenuItem') ${psSingleQuote(dlPat)}
$dlTriggered = $false
if (${triggerDl} -and (-not $isGenerating) -and $null -ne $dlBtn) {
  if (Invoke-Uia $dlBtn) { $dlTriggered = $true }
}
$respText = ''
if (${isResearch} -and (-not $isGenerating)) {
  $turnJson = [DshWinDesktop]::ReadTurnJson($pids, '${WINDOWS_BG_DESKTOP_NAME}', 0, '', '', $false) | ConvertFrom-Json
  if ($null -ne $turnJson -and $turnJson.responseText) { $respText = [string]$turnJson.responseText }
}
if ($hDesk -ne [IntPtr]::Zero) { $null = [DshWinDesktop]::CloseDesktop($hDesk) }
$phase = if ($quotaMsg) { 'quota_reached' } elseif ($isGenerating) { 'running' } elseif ($null -ne $dlBtn -or (${isResearch} -and $respText.Length -gt 80)) { 'completed' } else { 'running' }
@{ phase = $phase; isGenerating = $isGenerating; hasDownloadButton = ($null -ne $dlBtn); downloadTriggered = $dlTriggered; researchConfirmed = $researchConfirmed; quotaMessage = $quotaMsg; responseText = $respText } | ConvertTo-Json -Compress
`.trim()
}

export function parseWindowsNativeTurnJson(raw: string): NativeTurnSnapshot | null {
  const start = raw.indexOf('{')
  if (start < 0) return null
  try {
    const parsed = JSON.parse(raw.slice(start)) as Partial<NativeTurnSnapshot>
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
  } catch (err) {
    void err
    return null
  }
}

export function parseWindowsChatMediaPoll(raw: string): ChatMediaPollSnapshot | null {
  const start = raw.indexOf('{')
  if (start < 0) return null
  try {
    const p = JSON.parse(raw.slice(start)) as Partial<ChatMediaPollSnapshot>
    const phase = p.phase === 'running' || p.phase === 'completed' || p.phase === 'quota_reached'
      || p.phase === 'awaiting_takeover' || p.phase === 'failed'
      ? p.phase
      : ''
    return {
      phase,
      isGenerating: p.isGenerating === true,
      ...(typeof p.hasDownloadButton === 'boolean' ? { hasDownloadButton: p.hasDownloadButton } : {}),
      ...(p.downloadTriggered === true ? { downloadTriggered: true } : {}),
      ...(p.researchConfirmed === true ? { researchConfirmed: true } : {}),
      ...(typeof p.responseText === 'string' && p.responseText ? { responseText: p.responseText } : {}),
      ...(typeof p.quotaMessage === 'string' && p.quotaMessage ? { quotaMessage: p.quotaMessage } : {}),
      ...(typeof p.errorMessage === 'string' && p.errorMessage ? { errorMessage: p.errorMessage } : {}),
    }
  } catch (err) {
    void err
    return null
  }
}
