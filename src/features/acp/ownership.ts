// Ownership of `agy acp` processes.
//
// WHY
//   The stray reaper used to treat every `agy acp` that was a direct child of
//   the DSH host as "ours". That is wrong: EVERY plugin running inside the same
//   host spawns its `agy acp` from that same host process, so a sibling
//   plugin's server (ds-harness-remote's Antigravity backend, for example)
//   matched the pattern and was reaped as a "stray". The sibling then saw its
//   ACP exit with code 1 every few seconds and restarted it, until its restart
//   budget ran out ("ACP backend restart attempts exhausted").
//
//   Measured on 2026-12-04: 22 kills in ~80 minutes, in two families — one
//   every ~15 s (the `status()` observe window) and one every ~60 s (the idle
//   sweep). Both are the reaper's own timers, not the sibling's restart
//   backoff (1/2/4/8/15 s, monotonically increasing, never observed).
//
// HOW
//   Every `agy acp` this plugin spawns carries `--log-file <path>` pointing
//   into the plugin's own log directory (`<DSH_HOME>/agy-link/logs`). That
//   marker proves OWNERSHIP — "this process is mine" — and is used for
//   nothing else. It is never used to identify somebody else's process.
//
//   The value is parsed as an argument (not substring-matched), because the
//   path may be quoted when it contains spaces, and because a sibling could
//   otherwise name its own file ".../agy-link/..." by coincidence.

import { join } from 'node:path'
import { stateDir } from '../../common/config.ts'

/** The `--log-file` argument this plugin always adds to its own ACP spawns. */
export const ACP_LOG_FILE_FLAG = '--log-file'

/**
 * Extract the value of the `--log-file` argument from a command line.
 *
 * Returns `undefined` when the argument is absent or has no usable value.
 * Handles the three shapes a real command line can take:
 *   `--log-file C:\path\to\acp.log`
 *   `--log-file "C:\path with spaces\acp.log"`
 *   `--log-file 'C:\path with spaces\acp.log'`
 */
export function parseAcpLogFileArg(commandLine: string): string | undefined {
  if (typeof commandLine !== 'string') return undefined
  const at = commandLine.indexOf(ACP_LOG_FILE_FLAG)
  if (at < 0) return undefined
  const rest = commandLine.slice(at + ACP_LOG_FILE_FLAG.length).trim()
  if (rest === '' || rest.startsWith('-')) return undefined
  const quoted = /^"([^"]*)"|^'([^']*)'/.exec(rest)
  if (quoted !== null) {
    const value = quoted[1] ?? quoted[2] ?? ''
    return value === '' ? undefined : value
  }
  const bare = /^(\S+)/.exec(rest)
  if (bare === null) return undefined
  return bare[1]
}

/** Normalize a path for comparison: forward slashes, no trailing separator. */
function normalizePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+$/, '')
}

/**
 * The directory this plugin writes its ACP logs into. Every process it spawns
 * passes a `--log-file` inside this directory.
 */
export function ownedAcpLogDir(): string {
  return join(stateDir(), 'logs')
}

/**
 * True when `commandLine` names a process this plugin spawned.
 *
 * The test is deliberately one-directional: it proves that a process belongs to
 * this plugin. It never claims that a process belongs to somebody else — a
 * process that fails this check is simply not ours to kill.
 */
export function isOwnedAcpCommandLine(commandLine: string, logDir = ownedAcpLogDir()): boolean {
  const logFile = parseAcpLogFileArg(commandLine)
  if (logFile === undefined) return false
  const dir = normalizePath(logDir)
  const file = normalizePath(logFile)
  return file.startsWith(`${dir}/`)
}

/**
 * True when `commandLine` names a process spawned by a DIFFERENT plugin in the
 * same host — the case that used to be mis-reaped. Exposed for tests and for
 * the diagnostic log line that explains why a stray was left alone.
 */
export function isForeignAcpCommandLine(commandLine: string, logDir = ownedAcpLogDir()): boolean {
  if (!/\bacp\b/i.test(commandLine)) return false
  if (isOwnedAcpCommandLine(commandLine, logDir)) return false
  return parseAcpLogFileArg(commandLine) !== undefined
}
