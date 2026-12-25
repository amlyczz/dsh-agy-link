// Windows Credential Manager primitives & System Proxy auto-detection.
//
// On Windows, `agy.exe` resolves its Google credential from one process-global
// Credential Manager slot (via `zalando/go-keyring` -> CredRead/CredWrite).
// agy <= 1.5.29 uses `gemini:antigravity`; agy >= 1.5.30 supports
// `gemini:antigravity-unified` and picks it when the unified-session flag is
// present (legacy otherwise). HOME/USERPROFILE are ignored there, so
// per-account directory isolation does NOT isolate credentials.
//
// The safe handoff lives in ./credential-slot.ts. This module exposes raw
// read/write/delete primitives plus proxy detection and holds no account policy.
// Windows GUI hosts lack terminal proxy env, so proxy settings come from the
// Registry (`HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`).
import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { stateDir } from '../common/config.ts'
import { compareVersions } from '../runtime/agy/bin.ts'
import { getRuntimeAgyVersion } from '../runtime/agy/runtime-version.ts'

const IS_WIN = process.platform === 'win32'

/**
 * agy <= 1.5.29 stores its primary OAuth credential under the legacy keyring
 * account `antigravity`; agy >= 1.5.30 (including the 1.6.x CLI) uses the
 * unified account `antigravity-unified`. go-keyring maps
 * (service="gemini", user) to the Windows Credential Manager Generic target
 * `gemini:<user>`. Reading the wrong target makes the primary account look
 * signed out (issue #431), while writing the wrong target makes slot handoff
 * invisible to the running agy.
 */
export const UNIFIED_ANTIGRAVITY_CREDENTIAL_MIN_VERSION = '1.5.30'

export type AntigravityCredentialTargetKind = 'legacy' | 'unified'

export interface AntigravityCredentialTarget {
  readonly kind: AntigravityCredentialTargetKind
  readonly target: string
  readonly userName: string
}

export const ANTIGRAVITY_CREDENTIAL_TARGETS: Readonly<
  Record<AntigravityCredentialTargetKind, AntigravityCredentialTarget>
> = {
  legacy: { kind: 'legacy', target: 'gemini:antigravity', userName: 'antigravity' },
  unified: { kind: 'unified', target: 'gemini:antigravity-unified', userName: 'antigravity-unified' },
}

/** Map a probed agy version to its credential slot; null when the version is unknown/unparseable. */
export function antigravityCredentialTargetForVersion(
  version: string | null | undefined,
): AntigravityCredentialTargetKind | null {
  const match = version?.trim().match(/^v?(\d+\.\d+\.\d+)/)
  if (!match) return null
  return compareVersions(match[1] as string, UNIFIED_ANTIGRAVITY_CREDENTIAL_MIN_VERSION) >= 0
    ? 'unified'
    : 'legacy'
}

export type AntigravitySessionFlagState = 'present' | 'absent' | 'unreadable'

/** agy's unified-login switch (`AGY_UNIFIED_LOGIN`); enabled unless explicitly off. */
export function antigravityUnifiedLoginEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.AGY_UNIFIED_LOGIN
  return raw === undefined || ['', '1', 'true', 'on'].includes(raw.trim().toLowerCase())
}

/** agy 1.5.30+ uses this empty flag to choose the unified keyring entry over legacy. */
export function antigravityUnifiedSessionFlagPath(home: string = homedir()): string {
  return join(home, '.gemini', 'antigravity-unified-session')
}

export function readAntigravitySessionFlagState(home: string = homedir()): AntigravitySessionFlagState {
  try {
    statSync(antigravityUnifiedSessionFlagPath(home))
    return 'present'
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'absent' : 'unreadable'
  }
}

/**
 * Resolve the slot agy actually reads. Version only gates whether unified is
 * supported; the session flag decides the active track. If the flag cannot be
 * inspected, return null so callers fail closed instead of guessing a slot.
 */
export function resolveActiveAntigravityCredentialTarget(input: {
  version?: string | null
  env?: NodeJS.ProcessEnv
  flagState: AntigravitySessionFlagState
}): AntigravityCredentialTarget | null {
  if (!antigravityUnifiedLoginEnabled(input.env)) return ANTIGRAVITY_CREDENTIAL_TARGETS.legacy
  if (antigravityCredentialTargetForVersion(input.version) === 'legacy') {
    return ANTIGRAVITY_CREDENTIAL_TARGETS.legacy
  }
  if (input.flagState === 'unreadable') return null
  return input.flagState === 'present'
    ? ANTIGRAVITY_CREDENTIAL_TARGETS.unified
    : ANTIGRAVITY_CREDENTIAL_TARGETS.legacy
}

/**
 * Read order for the active slot. A unified track falls back to the legacy
 * entry only when the new credential is explicitly absent; an I/O error never
 * triggers a fallback. Legacy builds stay on legacy.
 */
export function antigravityCredentialReadOrder(
  target: AntigravityCredentialTarget | null,
): readonly AntigravityCredentialTargetKind[] {
  if (target === null) return []
  return target.kind === 'unified' ? ['unified', 'legacy'] : ['legacy']
}

/** Pure fallback decision: only explicit absence moves to the next target; an I/O error fails closed. */
export function pickAntigravityCredential(
  order: readonly AntigravityCredentialTargetKind[],
  read: (kind: AntigravityCredentialTargetKind) => WindowsCredentialReadResult,
): string | null {
  for (const kind of order) {
    const result = read(kind)
    if (result.state === 'error') return null
    if (result.state === 'found' && result.raw !== null && result.raw !== '') return result.raw
  }
  return null
}

const WIN_CRED_CS_SRC = `using System;
using System.Runtime.InteropServices;

public static class WinCredCli {
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredWrite([In] ref CREDENTIAL userCredential, [In] uint flags);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredRead(string target, int type, int flags, out IntPtr credential);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredDelete(string target, int type, int flags);

  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern void CredFree(IntPtr cred);

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags;
    public int Type;
    public string TargetName;
    public string Comment;
    public long LastWritten;
    public int CredentialBlobSize;
    public IntPtr CredentialBlob;
    public int Persist;
    public int AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }

  public static int Main(string[] args) {
    if (args.Length < 2) return 2;
    string action = args[0];
    string target = args[1];
    string user = args.Length > 2 ? args[2] : "antigravity";
    if (action == "read") {
      IntPtr p;
      if (!CredRead(target, 1, 0, out p)) {
        Console.Out.Write("ERR:" + Marshal.GetLastWin32Error());
        return 0;
      }
      try {
        CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
        byte[] b = new byte[c.CredentialBlobSize];
        if (c.CredentialBlobSize > 0 && c.CredentialBlob != IntPtr.Zero) {
          Marshal.Copy(c.CredentialBlob, b, 0, c.CredentialBlobSize);
        }
        Console.Out.Write("OK:" + Convert.ToBase64String(b));
      } finally {
        CredFree(p);
      }
      return 0;
    }
    if (action == "write") {
      string payload = Console.In.ReadToEnd().Trim();
      byte[] secret = Convert.FromBase64String(payload);
      CREDENTIAL c = new CREDENTIAL();
      c.Type = 1;
      c.TargetName = target;
      c.UserName = user;
      c.Persist = 2;
      c.CredentialBlobSize = secret.Length;
      IntPtr p = Marshal.AllocHGlobal(secret.Length);
      Marshal.Copy(secret, 0, p, secret.Length);
      c.CredentialBlob = p;
      bool ok;
      try {
        ok = CredWrite(ref c, 0);
      } finally {
        Marshal.FreeHGlobal(p);
      }
      Console.Out.Write(ok ? "True" : "False");
      return ok ? 0 : 1;
    }
    if (action == "delete") {
      bool ok = CredDelete(target, 1, 0);
      Console.Out.Write(ok ? "True" : "False");
      return 0;
    }
    return 2;
  }
}
`

const WIN_CRED_HASH = createHash('sha256').update(WIN_CRED_CS_SRC).digest('hex').slice(0, 8)
let helperDisabled = false
let cachedHelperPath: string | null = null

function findCscExe(): string | null {
  const windir = process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows'
  const candidates = [
    join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    join(windir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ]
  for (const cand of candidates) {
    if (existsSync(cand)) return cand
  }
  return null
}

/**
 * Compile and cache a tiny standalone .NET Win32 helper once per source hash so
 * Credential Manager reads/writes take ~15ms instead of ~1.5-3s per powershell.exe
 * Add-Type cold compilation. Falls back cleanly to PowerShell if csc.exe is absent.
 */
function ensureWinCredHelper(): string | null {
  if (!IS_WIN || helperDisabled) return null
  if (cachedHelperPath && existsSync(cachedHelperPath)) return cachedHelperPath
  const csc = findCscExe()
  if (!csc) {
    helperDisabled = true
    return null
  }
  const binDir = join(stateDir(), 'bin')
  const finalExe = join(binDir, `wincred-v1-${WIN_CRED_HASH}.exe`)
  if (existsSync(finalExe)) {
    cachedHelperPath = finalExe
    return finalExe
  }
  const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
  const tmpCs = join(binDir, `wincred-${stamp}.cs`)
  const tmpExe = join(binDir, `wincred-${stamp}.exe`)
  try {
    mkdirSync(binDir, { recursive: true })
    writeFileSync(tmpCs, WIN_CRED_CS_SRC, 'utf8')
    execFileSync(
      csc,
      ['/nologo', '/optimize+', '/target:exe', `/out:${tmpExe}`, tmpCs],
      { timeout: 20_000, windowsHide: true, stdio: 'ignore' },
    )
    try {
      renameSync(tmpExe, finalExe)
    } catch {
      if (!existsSync(finalExe)) throw new Error('failed to finalize wincred helper')
    }
    cachedHelperPath = finalExe
    return finalExe
  } catch {
    helperDisabled = true
    return null
  } finally {
    try { rmSync(tmpCs, { force: true }) } catch { /* ignore */ }
    try { rmSync(tmpExe, { force: true }) } catch { /* ignore */ }
  }
}

// Embedded PowerShell script using Win32 advapi32 CredRead/CredWrite/CredDelete.
// Write payload is read from stdin (never argv) so OAuth tokens do not leak to
// process lists, WMI, or PowerShell ScriptBlock command-line telemetry.
const WIN_CRED_SCRIPT = `
param($target, $user, $action)

$sig = @'
using System;
using System.Runtime.InteropServices;

public class WinCred {
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool CredWrite([In] ref CREDENTIAL userCredential, [In] uint flags);

  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool CredRead(string target, int type, int flags, out IntPtr credential);

  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool CredDelete(string target, int type, int flags);

  [DllImport("advapi32.dll", SetLastError=true)]
  public static extern void CredFree(IntPtr cred);

  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags;
    public int Type;
    public string TargetName;
    public string Comment;
    public long LastWritten;
    public int CredentialBlobSize;
    public IntPtr CredentialBlob;
    public int Persist;
    public int AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }

  public static bool Write(string target, string userName, byte[] secret) {
    CREDENTIAL c = new CREDENTIAL();
    c.Type = 1; // Generic
    c.TargetName = target;
    c.UserName = userName;
    c.Persist = 2; // Local machine
    c.CredentialBlobSize = secret.Length;
    IntPtr p = Marshal.AllocHGlobal(secret.Length);
    Marshal.Copy(secret, 0, p, secret.Length);
    c.CredentialBlob = p;
    try {
      return CredWrite(ref c, 0);
    } finally {
      Marshal.FreeHGlobal(p);
    }
  }

  public static string Read(string target) {
    IntPtr p;
    if (!CredRead(target, 1, 0, out p)) return "ERR:" + Marshal.GetLastWin32Error();
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      byte[] b = new byte[c.CredentialBlobSize];
      if (c.CredentialBlobSize > 0 && c.CredentialBlob != IntPtr.Zero) {
        Marshal.Copy(c.CredentialBlob, b, 0, c.CredentialBlobSize);
      }
      return "OK:" + Convert.ToBase64String(b);
    } finally {
      CredFree(p);
    }
  }

  public static bool Delete(string target) {
    return CredDelete(target, 1, 0);
  }
}
'@
Add-Type -TypeDefinition $sig -ErrorAction Stop

if ($action -eq "write") {
  $payload = [Console]::In.ReadToEnd().Trim()
  $bytes = [System.Convert]::FromBase64String($payload)
  $ok = [WinCred]::Write($target, $user, $bytes)
  [Console]::Out.Write($ok)
} elseif ($action -eq "read") {
  [Console]::Out.Write([WinCred]::Read($target))
} elseif ($action -eq "delete") {
  $ok = [WinCred]::Delete($target)
  [Console]::Out.Write($ok)
}
`

const HELPER_RETRY_COOLDOWN_MS = 60_000
let helperRetryAfter = 0

/** Execute an action against Windows Credential Manager (fast cached .exe with PowerShell fallback). */
function runWinCred(target: string, user: string, action: 'read' | 'write' | 'delete', payload = ''): string {
  const timeout = action === 'write' ? 30_000 : 8000
  const helper = Date.now() >= helperRetryAfter ? ensureWinCredHelper() : null
  if (helper) {
    try {
      const args = action === 'write' ? [action, target, user] : [action, target]
      return execFileSync(helper, args, {
        encoding: 'utf8',
        timeout,
        windowsHide: true,
        input: action === 'write' ? payload : undefined,
        stdio: [action === 'write' ? 'pipe' : 'ignore', 'pipe', 'ignore'],
      }).trim()
    } catch {
      // Back off temporarily instead of permanently disabling the native helper.
      helperRetryAfter = Date.now() + HELPER_RETRY_COOLDOWN_MS
    }
  }
  return execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `& { ${WIN_CRED_SCRIPT} }`, target, user, action],
    // A cold start compiles the C# P/Invoke shim via Add-Type: ~1-2s idle, and
    // many seconds while agy runs and builds compete for CPU.
    {
      encoding: 'utf8',
      timeout,
      windowsHide: true,
      input: action === 'write' ? payload : undefined,
      stdio: [action === 'write' ? 'pipe' : 'ignore', 'pipe', 'ignore'],
    },
  ).trim()
}

function execFileUtf8(
  file: string,
  args: readonly string[],
  timeout: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], { encoding: 'utf8', timeout, windowsHide: true }, (err, stdout) => {
      if (err) reject(err)
      else resolve((stdout ?? '').trim())
    })
  })
}

async function runWinCredReadAsync(target: string): Promise<string> {
  const helper = Date.now() >= helperRetryAfter ? ensureWinCredHelper() : null
  if (helper) {
    try {
      return await execFileUtf8(helper, ['read', target], 8000)
    } catch {
      helperRetryAfter = Date.now() + HELPER_RETRY_COOLDOWN_MS
    }
  }
  return execFileUtf8(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `& { ${WIN_CRED_SCRIPT} }`, target, 'antigravity', 'read'],
    8000,
  )
}

export interface WindowsCredentialReadResult {
  state: 'found' | 'not_found' | 'error'
  raw: string | null
}

const WINCRED_ERROR_NOT_FOUND = 1168

/** Parse the helper's `OK:<base64>` / `ERR:<win32>` output without conflating absence and I/O failure. */
export function parseWinCredReadResult(stdout: string): WindowsCredentialReadResult {
  const out = stdout.trim()
  if (out.startsWith('ERR:')) {
    return Number(out.slice(4)) === WINCRED_ERROR_NOT_FOUND
      ? { state: 'not_found', raw: null }
      : { state: 'error', raw: null }
  }
  if (out.startsWith('OK:')) {
    const b64 = out.slice(3)
    return b64 ? { state: 'found', raw: Buffer.from(b64, 'base64').toString('utf8') } : { state: 'found', raw: '' }
  }
  // Tolerate a previously cached helper built from the old plain-base64 protocol.
  if (!out) return { state: 'not_found', raw: null }
  return { state: 'found', raw: Buffer.from(out, 'base64').toString('utf8') }
}

const cachedWinCredRaw = new Map<string, { result: WindowsCredentialReadResult; time: number }>()

export function invalidateWindowsCredentialCache(): void {
  cachedWinCredRaw.clear()
}

function readWindowsCredentialResult(target: string, maxAgeMs: number): WindowsCredentialReadResult {
  if (!IS_WIN) return { state: 'not_found', raw: null }
  const now = Date.now()
  const cached = cachedWinCredRaw.get(target)
  if (cached && (now - cached.time) < maxAgeMs) {
    return cached.result
  }
  try {
    const out = runWinCred(target, 'antigravity', 'read')
    const result = parseWinCredReadResult(out)
    if (result.state !== 'error') cachedWinCredRaw.set(target, { result, time: now })
    return result
  } catch {
    return { state: 'error', raw: null }
  }
}

async function readWindowsCredentialResultAsync(target: string, maxAgeMs: number): Promise<WindowsCredentialReadResult> {
  if (!IS_WIN) return { state: 'not_found', raw: null }
  const now = Date.now()
  const cached = cachedWinCredRaw.get(target)
  if (cached && (now - cached.time) < maxAgeMs) {
    return cached.result
  }
  try {
    const out = await runWinCredReadAsync(target)
    const result = parseWinCredReadResult(out)
    if (result.state !== 'error') cachedWinCredRaw.set(target, { result, time: Date.now() })
    return result
  } catch {
    return { state: 'error', raw: null }
  }
}

/** Read raw UTF-8 credential blob from Windows Credential Manager (with short-lived in-memory caching). */
export function readWindowsCredentialRaw(target = 'gemini:antigravity', maxAgeMs = 2500): string | null {
  const result = readWindowsCredentialResult(target, maxAgeMs)
  return result.state === 'found' ? result.raw : null
}

/** Async non-blocking variant of `readWindowsCredentialRaw` for polling paths. */
export async function readWindowsCredentialRawAsync(target = 'gemini:antigravity', maxAgeMs = 2500): Promise<string | null> {
  const result = await readWindowsCredentialResultAsync(target, maxAgeMs)
  return result.state === 'found' ? result.raw : null
}

/** Write UTF-8 credential blob into Windows Credential Manager. */
export function writeWindowsCredentialRaw(
  secret: string,
  target = 'gemini:antigravity',
  userName = 'antigravity',
): boolean {
  if (!IS_WIN) return false
  try {
    const b64 = Buffer.from(secret, 'utf8').toString('base64')
    const out = runWinCred(target, userName, 'write', b64)
    const ok = out.toLowerCase() === 'true'
    // Always invalidate cache on write so post-write verification reads true OS state.
    cachedWinCredRaw.clear()
    return ok
  } catch {
    return false
  }
}

/** Delete a credential from Windows Credential Manager. */
export function deleteWindowsCredentialRaw(target = 'gemini:antigravity'): boolean {
  if (!IS_WIN) return false
  try {
    const out = runWinCred(target, 'antigravity', 'delete')
    const ok = out.toLowerCase() === 'true'
    cachedWinCredRaw.clear()
    return ok
  } catch {
    return false
  }
}

function currentAntigravityCredentialTarget(): AntigravityCredentialTarget | null {
  return resolveActiveAntigravityCredentialTarget({
    version: getRuntimeAgyVersion(),
    env: process.env,
    flagState: readAntigravitySessionFlagState(),
  })
}

/**
 * Read agy's active OAuth credential. A unified track falls back to legacy
 * only when the unified entry is explicitly absent; I/O failures fail closed.
 */
export function readAntigravityCredentialRaw(maxAgeMs = 2500): string | null {
  if (!IS_WIN) return null
  return pickAntigravityCredential(
    antigravityCredentialReadOrder(currentAntigravityCredentialTarget()),
    (kind) => readWindowsCredentialResult(ANTIGRAVITY_CREDENTIAL_TARGETS[kind].target, maxAgeMs),
  )
}

/** Async counterpart of `readAntigravityCredentialRaw` for quota/polling paths. */
export async function readAntigravityCredentialRawAsync(maxAgeMs = 2500): Promise<string | null> {
  if (!IS_WIN) return null
  for (const kind of antigravityCredentialReadOrder(currentAntigravityCredentialTarget())) {
    const result = await readWindowsCredentialResultAsync(ANTIGRAVITY_CREDENTIAL_TARGETS[kind].target, maxAgeMs)
    if (result.state === 'error') return null
    if (result.state === 'found' && result.raw !== null && result.raw !== '') return result.raw
  }
  return null
}

/** Write the slot agy's active session flag selects, with the matching go-keyring user name. */
export function writeAntigravityCredentialRaw(secret: string): boolean {
  if (!IS_WIN) return false
  const slot = currentAntigravityCredentialTarget()
  if (slot === null) return false
  return writeWindowsCredentialRaw(secret, slot.target, slot.userName)
}

/** Delete the slot agy's active session flag selects. */
export function deleteAntigravityCredentialRaw(): boolean {
  if (!IS_WIN) return false
  const slot = currentAntigravityCredentialTarget()
  return slot === null ? false : deleteWindowsCredentialRaw(slot.target)
}

// ---- System Proxy Detection (moved to src/runtime/net/system-proxy.ts) ----
export {
  detectSystemProxy,
  detectSystemProxyNonBlocking,
  invalidateProxyCache,
  parseMacScutilProxy,
  parseWindowsProxyServer,
  warmSystemProxyAsync,
} from '../runtime/net/system-proxy.ts'
