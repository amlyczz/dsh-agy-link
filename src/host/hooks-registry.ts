// Global `<agy home>/.gemini/config/hooks.json` registration, dead-entry
// pruning, and byte-exact restoration for the CLI `-p` `PostToolUse`
// `ask_question` bridge.

import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { writeFileAtomicSync } from '../common/atomic-write.ts'
import { resolveLightweightNodeRuntime } from '../runtime/agy/node-bin.ts'
import type { PluginConfig } from '../common/types.ts'

export const HOOKS_ENTRY_PREFIX = 'dsh-agy-ask'
/** Match `agy --print-timeout 240m` so human thinking time never trips agy's 30s default hook timeout. */
const ASK_HOOK_TIMEOUT_SECONDS = 14_400

export interface AskBridgeEndpoint {
  bridgeScript: string
  token: string
  url: string
  port: number
  close(): Promise<void>
}

export interface AskHooksRegistryState {
  server: AskBridgeEndpoint | null
  restores: Array<() => void>
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

function tryUnlink(file: string): boolean {
  try {
    unlinkSync(file)
    return true
  } catch {
    return false
  }
}

export function writePrivateConfigFile(file: string, content: string): void {
  writeFileAtomicSync(file, content, 0o600)
  if (process.platform === 'win32') return
  try {
    chmodSync(file, 0o600)
  } catch {
    return
  }
}

/**
 * Absolute path of the global `hooks.json` registry `agy` 1.5+ loads.
 * When `mcpOverride` is set (e.g. hermetic tests redirecting `mcpConfigPath`),
 * defaults next to it so tests never touch the developer's real `~/.gemini`.
 */
export function agyHooksConfigPath(
  override = '',
  mcpOverride = '',
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (override !== '') return override
  if (mcpOverride !== '') return join(dirname(mcpOverride), 'hooks.json')
  const gch = env.GEMINI_CLI_HOME
  if (typeof gch === 'string' && gch !== '') {
    return basename(gch) === '.gemini'
      ? join(gch, 'config', 'hooks.json')
      : join(gch, '.gemini', 'config', 'hooks.json')
  }
  const home = typeof env.HOME === 'string' && env.HOME !== '' ? env.HOME : homedir()
  return join(home, '.gemini', 'config', 'hooks.json')
}

export function hooksRegistryTargets(
  cfg: Pick<PluginConfig, 'hooksConfigPath' | 'mcpConfigPath'>,
  accountDirs: readonly string[],
  isolatedHome: (dir: string) => NodeJS.ProcessEnv,
): string[] {
  const targets = [agyHooksConfigPath(cfg.hooksConfigPath, cfg.mcpConfigPath)]
  if (cfg.hooksConfigPath === '') {
    for (const dir of accountDirs) {
      if (dir !== '') targets.push(agyHooksConfigPath('', '', isolatedHome(dir)))
    }
  }
  return Array.from(new Set(targets))
}

export function hooksEntryKey(port: number): string {
  return HOOKS_ENTRY_PREFIX + '-' + String(port)
}

function shQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'"
}

function winQuote(value: string): string {
  return '"' + value.replace(/"/g, '""') + '"'
}

/**
 * Shell command `agy` executes for the `ask_question` `PostToolUse` hook.
 * Carries `--port` so concurrent DSH hosts never double-fire on each other's
 * child processes, and `--pid` so stale crashed-host entries can be pruned.
 */
export function hookCommandFor(
  bridgeScript: string,
  port: number,
  execPath: string,
  isElectron: boolean,
  platform: NodeJS.Platform = process.platform,
  pid: number = process.pid,
): string {
  const flags = `--hook-ask-question --port ${String(port)} --pid ${String(pid)}`
  if (platform === 'win32') {
    const prefix = isElectron ? 'set "ELECTRON_RUN_AS_NODE=1" && ' : ''
    return `${prefix}${winQuote(execPath)} ${winQuote(bridgeScript)} ${flags}`
  }
  const prefix = isElectron ? 'ELECTRON_RUN_AS_NODE=1 ' : ''
  return `${prefix}${shQuote(execPath)} ${shQuote(bridgeScript)} ${flags}`
}

export function hooksEntry(
  bridge: { bridgeScript: string; port: number },
  execPath: string,
  isElectron: boolean,
  platform: NodeJS.Platform = process.platform,
  pid: number = process.pid,
): Record<string, unknown> {
  return {
    PostToolUse: [
      {
        matcher: 'ask_question',
        hooks: [
          {
            type: 'command',
            command: hookCommandFor(bridge.bridgeScript, bridge.port, execPath, isElectron, platform, pid),
            timeout: ASK_HOOK_TIMEOUT_SECONDS,
          },
        ],
      },
    ],
  }
}

function extractHookPid(entry: unknown): number | null {
  try {
    const text = JSON.stringify(entry)
    const m = /--pid\s+(\d+)/.exec(text)
    return m && m[1] ? Number(m[1]) : null
  } catch {
    return null
  }
}

export function pruneDeadHooksEntries(file: string): number {
  if (!existsSync(file)) return 0
  let root: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 0
    root = parsed as Record<string, unknown>
  } catch {
    return 0
  }
  let dropped = 0
  for (const [key, val] of Object.entries(root)) {
    if (!key.startsWith(HOOKS_ENTRY_PREFIX + '-')) continue
    const pid = extractHookPid(val)
    if (pid === null || !isPidAlive(pid)) {
      delete root[key]
      dropped++
    }
  }
  if (dropped === 0) return 0
  if (Object.keys(root).length === 0) {
    tryUnlink(file)
  } else {
    writePrivateConfigFile(file, JSON.stringify(root, null, 2) + '\n')
  }
  return dropped
}

export function pruneHooksRegistryTargets(targets: readonly string[], log?: (msg: string) => void): void {
  for (const file of targets) {
    try {
      pruneDeadHooksEntries(file)
    } catch (err) {
      log?.('hooks: could not prune ' + file + ': ' + String(err))
    }
  }
}

/**
 * Merge our `PostToolUse` `ask_question` hook entry into `hooks.json` and
 * return a restore closure that preserves foreign hooks and concurrent DSH
 * hosts (same crash-safe lifecycle contract as `writeMcpConfig`).
 */
export function writeHooksConfig(
  file: string,
  bridge: { bridgeScript: string; port: number },
): () => void {
  const key = hooksEntryKey(bridge.port)
  let previous: string | null = null
  try {
    if (existsSync(file)) previous = readFileSync(file, 'utf8')
  } catch {
    previous = null
  }
  let root: Record<string, unknown> = {}
  if (previous !== null) {
    try {
      const v: unknown = JSON.parse(previous)
      if (v && typeof v === 'object' && !Array.isArray(v)) root = v as Record<string, unknown>
    } catch {
      root = {}
    }
  }
  for (const [existingKey, val] of Object.entries(root)) {
    if (existingKey === key || !existingKey.startsWith(HOOKS_ENTRY_PREFIX + '-')) continue
    const pid = extractHookPid(val)
    if (pid === null || !isPidAlive(pid)) delete root[existingKey]
  }
  const rt = resolveLightweightNodeRuntime()
  root[key] = hooksEntry(bridge, rt.nodeBin, rt.isElectron)
  let written = false
  let writtenBytes = ''
  try {
    mkdirSync(dirname(file), { recursive: true })
    writtenBytes = JSON.stringify(root, null, 2) + '\n'
    writePrivateConfigFile(file, writtenBytes)
    written = true
  } catch {
    return () => {}
  }
  return () => {
    try {
      if (!written || !existsSync(file)) return
      const current = readFileSync(file, 'utf8')
      if (current === writtenBytes && previous !== null) {
        writePrivateConfigFile(file, previous)
        return
      }
      const v: unknown = JSON.parse(current)
      if (!v || typeof v !== 'object' || Array.isArray(v)) return
      const live = v as Record<string, unknown>
      if (!(key in live)) return
      delete live[key]
      if (Object.keys(live).length === 0) {
        tryUnlink(file)
      } else {
        writePrivateConfigFile(file, JSON.stringify(live, null, 2) + '\n')
      }
    } catch {
      return
    }
  }
}

const registeredHookFiles = new WeakMap<AskBridgeEndpoint, Set<string>>()

export function registerAskHooksConfig(state: AskHooksRegistryState, file: string): void {
  const server = state.server
  if (server === null) return
  let files = registeredHookFiles.get(server)
  if (files === undefined) {
    files = new Set<string>()
    registeredHookFiles.set(server, files)
  }
  if (files.has(file)) return
  files.add(file)
  state.restores.push(writeHooksConfig(file, server))
}

export async function teardownAskHooksState(state: AskHooksRegistryState): Promise<void> {
  for (const undo of state.restores) undo()
  state.restores = []
  const server = state.server
  state.server = null
  if (server !== null) {
    registeredHookFiles.delete(server)
    await server.close()
  }
}
