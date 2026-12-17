import { createHash } from 'node:crypto'
import type { PermissionMode } from '../../common/types.ts'
import { isWslUncPath } from '../../domain/credentials/docs.ts'
import type { AcpProcess } from './client.ts'

export interface ProcessRequest {
  bin: string
  cwd: string
  env?: NodeJS.ProcessEnv
  sessionKey?: string
  accountId?: string
  mode: PermissionMode
  sandbox: boolean
  agent: string
  addDirs?: readonly string[]
  preemptAutoUpdate?: boolean
  /** Account this process must authenticate as (gate 2 identity check). */
  expectedEmail?: string
  /** Account has its own isolated HOME; keyring fallback means wrong account. */
  expectedIsolated?: boolean
  /** True when this process depends on the shared Windows Credential Manager slot (legacy agy < 1.5). */
  usesSharedSlot?: boolean
  multiplex?: boolean
  settingsTag?: string // different startup settings must not reuse this process
}

// Only the digest is used in the map. Keep the public account prefix and scope
// markers for credential rotation, capacity policies and existing status consumers.
export function processKey(opts: ProcessRequest): string {
  const scope = opts.env?.DSH_MCP_ROUTE
  const wsl = process.platform === 'win32' && isWslUncPath(opts.cwd) ? '|wsl' : ''
  const base = [opts.accountId || 'primary', opts.mode, opts.sandbox ? '1' : '0', opts.agent, opts.settingsTag ?? '']
  const session = opts.sessionKey?.trim()
  const scoped = !scope ? '' : (session ? '|session:' : '|scope:') + createHash('sha256').update(session || scope).digest('hex')
  const signature = createHash('sha256').update(JSON.stringify([
    base, opts.bin, opts.cwd, [...new Set(opts.addDirs)].sort(), opts.preemptAutoUpdate !== false,
    opts.expectedEmail, !!opts.expectedIsolated, !!opts.usesSharedSlot, !!opts.multiplex,
    opts.env?.HOME, opts.env?.USERPROFILE, opts.env?.XDG_CONFIG_HOME,
  ])).digest('hex')
  return base.join('|') + wsl + scoped + '|startup:' + signature
}

export type ExitCause = 'idle' | 'capacity' | 'account-switch' | 'reauth' | 'mode-switch' | 'drain' |
  'handoff' | 'opening' | 'unproven' |
  'mismatch' | 'unauthenticated' | 'deleted' | 'shutdown'

/** Every pool exit, including a late close callback, must go through this decision. */
export function exitDecision(proc: AcpProcess, cause: ExitCause, occupied: boolean) {
  if (cause === 'deleted' || cause === 'shutdown' || cause === 'mismatch' || cause === 'unauthenticated') return 'revoke'
  if (!occupied && proc.hasExited?.()) return 'exited'
  if (cause === 'handoff') return occupied || proc.sessionCount > 1 ? 'keep' : 'close'
  if (cause === 'idle' && occupied) return 'keep'
  if (occupied || proc.residentIds?.length) return 'drain'
  return 'close'
}
