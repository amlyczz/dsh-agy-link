// Deferred, best-effort housekeeping that must NOT run on the plugin-load path.
//
// Everything here used to run inline from runBootHygiene(): sweeping staging
// dirs, pruning old logs, mirroring the whole ecosystem into every isolated
// account home, and (implicitly) leaving agy's per-conversation presence locks
// and orphaned MCP servers behind. On a pool of 8 accounts that is a few
// hundred file stats plus a full ecosystem copy before the first frame, and the
// leftovers accumulate on every start.
//
// The rule now: at boot, only do what a turn immediately depends on
// (credentials, store hygiene). Everything else waits for an idle moment, runs
// once, and reports a single summary line.
import { readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import type { ManagedAccount } from '../common/pool-types.ts'
import { sweepDirAsync, type SweepRun } from '../common/dir-sweep.ts'
import { parseCimDate, pidAlive, readProcessTable, readProcessTableAsync, type ProcessRow } from '../runtime/agy/process-table.ts'

// Re-exported so existing diagnostics/scripts keep one import site for the
// machine process table.
export { parseCimDate, pidAlive, readProcessTable, readProcessTableAsync, type ProcessRow }

/** Presence locks older than this are certainly from finished conversations. */
export const PRESENCE_LOCK_MAX_AGE_MS = 24 * 60 * 60 * 1000
const MIN_ORPHAN_AGE_MS = 5 * 60 * 1000

/**
 * agy writes a zero-byte `<conversation-id>.lock` into
 * `<account>/.gemini/antigravity-cli/presence/` for every conversation and never
 * removes it. Hundreds of them pile up across a pool; they are pure noise once
 * the conversation is a day old (agy recreates one on demand).
 *
 * Returns the number of files removed. Never throws.
 */
export function sweepStalePresenceLocks(accountDir: string, now = Date.now(), maxAgeMs = PRESENCE_LOCK_MAX_AGE_MS): number {
  const dir = join(accountDir, '.gemini', 'antigravity-cli', 'presence')
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return 0
  }
  let removed = 0
  for (const name of names) {
    if (!name.endsWith('.lock')) continue
    const full = join(dir, name)
    try {
      const st = statSync(full)
      if (!st.isFile() || now - st.mtimeMs < maxAgeMs) continue
      rmSync(full, { force: true })
      removed++
    } catch {
      // A lock another process is holding: leave it.
      continue
    }
  }
  return removed
}

/** Non-blocking {@link sweepStalePresenceLocks} for the deferred pass; stops when `run` does. */
export function sweepStalePresenceLocksAsync(accountDir: string, run: SweepRun, now = Date.now(), maxAgeMs = PRESENCE_LOCK_MAX_AGE_MS): Promise<number> {
  return sweepDirAsync(presenceDirOf(accountDir), run, {
    matches: (name) => name.endsWith('.lock'),
    expired: (st) => st.isFile() && now - st.mtimeMs >= maxAgeMs,
  })
}

/**
 * Explicit MCP server / bridge command-line patterns safe to reap once orphaned.
 * Never matches bare `'mcp'` substrings (which would falsely kill unrelated tools
 * such as `icmp`, `cmpt`, or user paths containing `mcpherson`).
 */
const MCP_SERVER_RE =
  /(?:^|[\s\\/._-])(?:(?:godot|blender|computer-use|chrome-devtools|playwright|filesystem|github|fetch|memory|sqlite|postgres|context7|sequential-thinking)-mcp|mcp-(?:server|sanitize|proxy)|mcp-sanitize\.mjs|bridge\.mjs)(?:$|\b|[@\s\\/._-])/i

/** Shims owned exclusively by dsh-agy-link (safe to reap even when reparented to POSIX PID 1). */
const OWN_SHIM_RE = /(?:^|[\s\\/])(?:mcp-sanitize\.mjs|dsh-agy-link[\\/]dist[\\/]bridge\.mjs)(?:$|[\s"'])/i

function looksLikeMcpServer(commandLine: string): boolean {
  return MCP_SERVER_RE.test(commandLine)
}

/**
 * Orphans worth killing: an MCP-server-looking process whose parent is gone and
 * which has been running long enough that it cannot be a server booting for a
 * live agy process. Pure so tests can drive it with a fake process table.
 *
 * A row with an UNKNOWN start time is never killed: `ConvertTo-Json` renders CIM
 * `CreationDate` as `/Date(…)/`, and a parse failure must degrade to "leave it
 * alone", not to "age 0, kill it".
 */
export function pickOrphanMcpProcesses(
  rows: readonly ProcessRow[],
  isAlive: (pid: number) => boolean,
  now = Date.now(),
  minAgeMs = MIN_ORPHAN_AGE_MS,
): number[] {
  const pids = new Set(rows.map((r) => r.pid))
  const out: number[] = []
  for (const row of rows) {
    if (row.pid <= 0 || row.pid === process.pid) continue
    if (row.parentPid === 0) continue
    const reparentedOwnShim = row.parentPid === 1 && OWN_SHIM_RE.test(row.commandLine)
    // A live parent inside the table is not orphaned even if kill(0) lies,
    // except POSIX PID 1 reparenting for shims owned exclusively by dsh-agy-link.
    if (!reparentedOwnShim) {
      if (pids.has(row.parentPid)) continue
      if (isAlive(row.parentPid)) continue
    }
    if (!looksLikeMcpServer(row.commandLine)) continue
    if (row.startedAtMs <= 0) continue
    if (now - row.startedAtMs < minAgeMs) continue
    out.push(row.pid)
  }
  return out
}

/** Kill one orphan MCP process. Windows needs `/T /F`; POSIX escalates. */
export function killOrphan(pid: number): void {
  try {
    if (process.platform === 'win32') {
      const child = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      child.on('error', () => {})
      return
    }
    process.kill(pid, 'SIGTERM')
  } catch (err) {
    // Process already exited or cannot be signalled by this user.
    if ((err as NodeJS.ErrnoException)?.code === 'ESRCH') return
    return
  }
}

/**
 * Reap orphaned MCP servers left behind by agy processes that exited without
 * killing their children (agy's `models` / `/usage` / `--version` probes do
 * exactly that). Returns the pids killed.
 */
export function reapOrphanedMcpServers(now = Date.now(), minAgeMs = MIN_ORPHAN_AGE_MS): number[] {
  const rows = readProcessTable()
  if (rows.length === 0) return []
  const pids = pickOrphanMcpProcesses(rows, pidAlive, now, minAgeMs)
  for (const pid of pids) killOrphan(pid)
  return pids
}

/** Non-blocking variant of {@link reapOrphanedMcpServers} using async process table reads. */
export async function reapOrphanedMcpServersAsync(now = Date.now(), minAgeMs = MIN_ORPHAN_AGE_MS): Promise<number[]> {
  const rows = await readProcessTableAsync()
  if (rows.length === 0) return []
  const pids = pickOrphanMcpProcesses(rows, pidAlive, now, minAgeMs)
  for (const pid of pids) killOrphan(pid)
  return pids
}

/** Where the per-account presence locks live (exported for diagnostics). */
export function presenceDirOf(accountDir: string): string {
  return join(accountDir, '.gemini', 'antigravity-cli', 'presence')
}

/** Where per-account crash dumps live (exported for diagnostics). */
export function crashesDirOf(accountDir: string): string {
  return join(accountDir, '.gemini', 'antigravity-cli', 'crashes')
}

/** Sweep old crash dump files inside one account's `.gemini/antigravity-cli/crashes`. */
export function sweepOldCrashesAsync(
  accountDir: string,
  run: SweepRun,
  now = Date.now(),
  maxAgeMs = 7 * 86_400_000,
): Promise<number> {
  return sweepDirAsync(crashesDirOf(accountDir), run, {
    matches: () => true,
    expired: (st) => st.isFile() && now - st.mtimeMs > maxAgeMs,
  })
}

/** Sweep old diagnostic artifacts inside `<stateDir>/diagnostics`. */
export function sweepDiagnosticsAsync(
  diagnosticsDir: string,
  run: SweepRun,
  now = Date.now(),
  maxAgeMs = 7 * 86_400_000,
): Promise<number> {
  return sweepDirAsync(diagnosticsDir, run, {
    matches: () => true,
    expired: (st) => st.isFile() && now - st.mtimeMs > maxAgeMs,
  })
}

export interface MaintenanceDeps {
  /** Read lazily: accounts are added and removed while DSH runs. */
  accounts: () => readonly ManagedAccount[]
  sweepStaging: () => number
  sweepLogs: () => number
  /** Used by the scheduled pass instead of the synchronous sweeps when present. */
  sweepStagingAsync?: (run: SweepRun) => Promise<number>
  sweepLogsAsync?: (run: SweepRun) => Promise<number>
  /** Sweep expired `context-transfer/` archives (24h TTL). */
  sweepContextTransfersAsync?: () => Promise<number>
  /** Sweep expired crash dumps across managed accounts. */
  sweepCrashesAsync?: (run: SweepRun, now: number) => Promise<number>
  /** Sweep expired files in `<stateDir>/diagnostics`. */
  sweepDiagnosticsAsync?: (run: SweepRun, now: number) => Promise<number>
  syncEcosystem?: () => void | Promise<unknown>
  log: (msg: string, level?: 'info' | 'warn') => void
  /** Opt-out for operators who do not want the plugin touching any process. */
  reapOrphans: boolean
  /** Optional seam for testing async orphan reaping. */
  reapOrphansAsync?: (now: number) => Promise<number[]>
  now?: () => number
}

function safeRunCount(fn: () => number): number {
  try {
    return fn()
  } catch {
    return 0
  }
}

function safeRunVoid(fn: (() => unknown) | undefined): boolean {
  if (!fn) return true
  try {
    void fn()
    return true
  } catch {
    return false
  }
}

function collectMaintenanceSteps(
  deps: MaintenanceDeps,
  now: number,
): { presence: number; staging: number; logs: number } {
  let presence = 0
  let accounts: readonly ManagedAccount[] = []
  try {
    accounts = deps.accounts()
  } catch {
    accounts = []
  }
  for (const acc of accounts) {
    if (!acc.dir || acc.systemHome === true) continue
    presence += safeRunCount(() => sweepStalePresenceLocks(acc.dir!, now))
  }
  return {
    presence,
    staging: safeRunCount(deps.sweepStaging),
    logs: safeRunCount(deps.sweepLogs),
  }
}

function logMaintenanceSummary(
  log: (msg: string) => void,
  result: { presence: number; staging: number; logs: number; contextTransfers?: number; crashes?: number; diagnostics?: number; reaped: number[] },
): void {
  const parts: string[] = []
  if (result.presence > 0) parts.push(result.presence + ' stale presence lock(s)')
  if (result.staging > 0) parts.push(result.staging + ' staging dir(s)')
  if (result.logs > 0) parts.push(result.logs + ' old log(s)')
  if ((result.contextTransfers ?? 0) > 0) parts.push(result.contextTransfers + ' expired context-transfer file(s)')
  if ((result.crashes ?? 0) > 0) parts.push(result.crashes + ' old crash dump(s)')
  if ((result.diagnostics ?? 0) > 0) parts.push(result.diagnostics + ' old diagnostic file(s)')
  if (result.reaped.length > 0) parts.push(result.reaped.length + ' orphaned MCP process(es)')
  if (parts.length > 0) log('[agy-link] maintenance: swept ' + parts.join(', '))
}

/** One maintenance pass; each step is isolated so a failure cannot skip the rest. */
export function runMaintenancePass(deps: MaintenanceDeps): { presence: number; staging: number; logs: number; reaped: number[] } {
  const now = (deps.now ?? Date.now)()
  const { presence, staging, logs } = collectMaintenanceSteps(deps, now)
  let reaped: number[] = []
  if (deps.reapOrphans) {
    try {
      reaped = reapOrphanedMcpServers(now)
    } catch {
      reaped = []
    }
  }
  safeRunVoid(deps.syncEcosystem)
  const result = { presence, staging, logs, reaped }
  logMaintenanceSummary(deps.log, result)
  return result
}

async function collectMaintenanceStepsAsync(
  deps: MaintenanceDeps,
  now: number,
  run: SweepRun,
): Promise<{ presence: number; staging: number; logs: number; contextTransfers: number; crashes: number; diagnostics: number }> {
  const warn = (err: unknown): void => {
    if (!run.stopped) run.log('[agy-link] maintenance: ' + String(err), 'warn')
  }
  let accounts: readonly ManagedAccount[] = []
  try {
    accounts = deps.accounts()
  } catch (err) {
    warn(err)
  }
  let presence = 0
  for (const acc of accounts) {
    if (run.stopped) break
    if (typeof acc?.dir !== 'string' || acc.dir === '' || acc.systemHome === true) continue
    try {
      presence += await sweepStalePresenceLocksAsync(acc.dir, run, now)
    } catch (err) {
      warn(err)
    }
  }
  let staging = 0
  try {
    if (!run.stopped) staging = await (deps.sweepStagingAsync?.(run) ?? deps.sweepStaging())
  } catch (err) {
    warn(err)
  }
  let logs = 0
  try {
    if (!run.stopped) logs = await (deps.sweepLogsAsync?.(run) ?? deps.sweepLogs())
  } catch (err) {
    warn(err)
  }
  let contextTransfers = 0
  try {
    if (!run.stopped && deps.sweepContextTransfersAsync) {
      contextTransfers = await deps.sweepContextTransfersAsync()
    }
  } catch (err) {
    warn(err)
  }
  let crashes = 0
  try {
    if (!run.stopped && deps.sweepCrashesAsync) {
      crashes = await deps.sweepCrashesAsync(run, now)
    }
  } catch (err) {
    warn(err)
  }
  let diagnostics = 0
  try {
    if (!run.stopped && deps.sweepDiagnosticsAsync) {
      diagnostics = await deps.sweepDiagnosticsAsync(run, now)
    }
  } catch (err) {
    warn(err)
  }
  return { presence, staging, logs, contextTransfers, crashes, diagnostics }
}

/** Non-blocking maintenance pass: async file sweeps, process reaping and ecosystem sync. */
export async function runMaintenancePassAsync(
  deps: MaintenanceDeps,
  run: SweepRun = { stopped: false, log: deps.log },
): Promise<{ presence: number; staging: number; logs: number; contextTransfers: number; crashes: number; diagnostics: number; reaped: number[] }> {
  const now = (deps.now ?? Date.now)()
  const { presence, staging, logs, contextTransfers, crashes, diagnostics } = await collectMaintenanceStepsAsync(deps, now, run)
  if (run.stopped) return { presence, staging, logs, contextTransfers, crashes, diagnostics, reaped: [] }
  let reaped: number[] = []
  if (deps.reapOrphans) {
    try {
      reaped = await (deps.reapOrphansAsync?.(now) ?? reapOrphanedMcpServersAsync(now))
    } catch {
      reaped = []
    }
  }
  if (run.stopped) return { presence, staging, logs, contextTransfers, crashes, diagnostics, reaped }
  try {
    await deps.syncEcosystem?.()
  } catch (err) {
    if (!run.stopped) deps.log('[agy-link] maintenance: ' + String(err), 'warn')
  }
  const result = { presence, staging, logs, contextTransfers, crashes, diagnostics, reaped }
  logMaintenanceSummary(deps.log, result)
  return result
}

/**
 * Schedule the deferred pass. Runs once shortly after boot (after the boot
 * probe has had its idle window) and then on a long interval, always unref'd so
 * it can never hold DSH open. The returned stop function ends an in-flight pass
 * between files and resolves once it has settled.
 */
export function scheduleBootMaintenance(
  deps: MaintenanceDeps,
  options: { initialDelayMs?: number; intervalMs?: number } = {},
): () => Promise<void> {
  const initial = options.initialDelayMs ?? 12_000
  const interval = options.intervalMs ?? 30 * 60_000
  const run: SweepRun = { stopped: false, log: deps.log }
  let pending: Promise<unknown> | null = null
  const pass = (): void => {
    if (run.stopped || pending !== null) return
    pending = runMaintenancePassAsync(deps, run)
      .catch((err: unknown) => {
        if (!run.stopped) deps.log('[agy-link] maintenance: ' + String(err), 'warn')
      })
      .finally(() => {
        pending = null
      })
  }
  const first = setTimeout(pass, initial)
  first.unref?.()
  const timer = setInterval(pass, interval)
  timer.unref?.()
  return async () => {
    run.stopped = true
    clearTimeout(first)
    clearInterval(timer)
    await pending
  }
}
/**
 * Startup-cost lines for `/agy doctor`: what the NEXT agy spawn will pay before
 * it can answer, and what the previous runs left behind.
 *
 * `agy` forks every server in the MCP registry for `models` / `/usage` /
 * `--version`, so a registry entry pinned to `@latest` re-resolves against the
 * npm registry on every single spawn (~1.4 s each) and multiplies by the number
 * of accounts being probed.
 */
export function describeStartupCost(
  registryFile: string,
  accounts: readonly ManagedAccount[],
  now = Date.now(),
): string[] {
  const lines: string[] = []
  const isolated = accounts.filter((a) => a.dir !== undefined && a.dir !== '' && a.systemHome !== true)
  lines.push('- startup cost: ' + accounts.length + ' pool account(s), ' + isolated.length + ' with an isolated home')
  let staleLocks = 0
  for (const acc of isolated) {
    if (!acc.dir) continue
    try {
      const dir = presenceDirOf(acc.dir)
      for (const name of readdirSync(dir)) {
        if (!name.endsWith('.lock')) continue
        try {
          if (now - statSync(join(dir, name)).mtimeMs >= PRESENCE_LOCK_MAX_AGE_MS) staleLocks++
        } catch {
          continue
        }
      }
    } catch {
      // No presence dir for this account.
      continue
    }
  }
  if (staleLocks > 0) {
    lines.push('  - ' + staleLocks + ' stale presence lock(s) — swept automatically by the deferred maintenance pass')
  }
  let servers: Array<[string, unknown]> = []
  try {
    const raw = readFileSync(registryFile, 'utf8')
    const parsed = JSON.parse(raw) as { mcpServers?: Record<string, unknown> }
    if (parsed.mcpServers && typeof parsed.mcpServers === 'object') servers = Object.entries(parsed.mcpServers)
  } catch {
    return lines
  }
  if (servers.length === 0) return lines
  lines.push('- MCP registry: ' + servers.length + ' server(s) forked by EVERY agy spawn (' + registryFile + ')')
  let unpinned = 0
  for (const [name, entry] of servers) {
    const rec = (entry ?? {}) as { command?: unknown; args?: unknown }
    const argv = [typeof rec.command === 'string' ? rec.command : '', ...(Array.isArray(rec.args) ? rec.args.map((a) => String(a)) : [])]
    const cmdline = argv.join(' ')
    const latest = cmdline.includes("@latest")
    const npx = /(^|[\\/\s])npx(\.cmd)?(\s|$)/i.test(cmdline)
    if (latest) unpinned++
    lines.push('  - ' + name + (latest ? ' — @latest re-resolves on every spawn (~1.4 s), pin a version' : npx ? ' — npx (first run may fetch)' : ''))
  }
  if (unpinned > 0) {
    lines.push('  - ' + unpinned + ' unpinned server(s): each boot probe pays the registry lookup again. Pin versions in ' + registryFile + '.')
  }
  return lines
}
