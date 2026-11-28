// Active subscription-tier probe over `agy acp` (`_meta.antigravity.tier`).
//
// `agy -p /usage` and the Cloud Code quota endpoints omit the subscription tier
// on agy 1.5.15+ (Pro and Ultra return identical quota groups). `agy acp`
// advertises `agentCapabilities._meta.antigravity.tier: true` on `initialize` and
// attaches `_meta.antigravity.tier` to `session/resume`, `session/load`, and
// `session/new` without invoking `authenticate` (no browser popup).
import { spawn, type ChildProcess } from 'node:child_process'
import { tmpdir } from 'node:os'
import type { AccountPlanTier, ManagedAccount } from '../common/pool-types.ts'
import { parseAcpPlanTier } from '../common/plan-tier.ts'
import { CLI_USAGE_TIMEOUT_RETRY_MS } from '../common/timeouts.ts'
import { isCmdShim, windowsQuote } from '../runtime/agy/bin.ts'
import { consoleOutputEncoding, makeLineDecoder } from '../runtime/agy/console.ts'
import { nodeScriptEnv, supportsSshIsolation, withAgyQuietEnv } from '../runtime/agy/env.ts'
import { killTree } from '../runtime/agy/process.ts'
import { preemptAgyAutoUpdate } from './auto-updater.ts'
import { credentialSlotMutex } from './credential-slot.ts'

export interface ReadAgyAcpPlanTierOptions {
  bin: string
  env: NodeJS.ProcessEnv
  timeoutMs?: number
  signal?: AbortSignal
  preemptAutoUpdate?: boolean
}

function spawnAcpProbeChild(bin: string, cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
  const isWin = process.platform === 'win32'
  const detached = !isWin
  if (isWin && isCmdShim(bin)) {
    return spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', [bin, 'acp'].map(windowsQuote).join(' ')], {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsVerbatimArguments: true,
      windowsHide: true,
    })
  }
  if (/\.(?:m?js|cjs)$/i.test(bin)) {
    return spawn(process.execPath, [bin, 'acp'], {
      cwd,
      env: nodeScriptEnv(env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached,
    })
  }
  return spawn(bin, ['acp'], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    detached,
  })
}

function serverSupportsAcpTier(initResult: Record<string, unknown>): boolean {
  const caps = (initResult.agentCapabilities ?? initResult.capabilities) as Record<string, unknown> | undefined
  if (!caps || typeof caps !== 'object') return false
  const meta = caps._meta as Record<string, unknown> | undefined
  if (!meta || typeof meta !== 'object') return false
  const agy = meta.antigravity as Record<string, unknown> | undefined
  return agy?.tier === true
}

/**
 * Spawn one short-lived `agy acp` process and read `_meta.antigravity.tier`
 * via `initialize` → `session/list` → `session/resume` (or `session/new`) →
 * `session/close`. Never calls `authenticate`, never throws, never rejects.
 */
export async function readAgyAcpPlanTier(opts: ReadAgyAcpPlanTierOptions): Promise<AccountPlanTier | null> {
  if (opts.signal?.aborted) return null
  const cwd = tmpdir()
  const env = withAgyQuietEnv(opts.env)
  const isNode = /\.(?:m?js|cjs)$/i.test(opts.bin)
  if (opts.preemptAutoUpdate !== false && !isNode) preemptAgyAutoUpdate(env)

  let child: ChildProcess
  try {
    child = spawnAcpProbeChild(opts.bin, cwd, env)
  } catch {
    return null
  }

  let nextId = 1
  let lineBuf = ''
  let closed = false
  const pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (err: Error) => void }>()

  const failAll = (err: Error): void => {
    closed = true
    for (const entry of pending.values()) entry.reject(err)
    pending.clear()
  }

  const dec = makeLineDecoder(consoleOutputEncoding())
  child.stdin?.on('error', () => {})
  child.stderr?.on('data', () => {})
  child.stdout?.on('data', (chunk: Buffer) => {
    const text = dec.push(chunk)
    if (text === '') return
    lineBuf += text
    let nl: number
    while ((nl = lineBuf.indexOf('\n')) >= 0) {
      const line = lineBuf.slice(0, nl).replace(/\r$/, '').trim()
      lineBuf = lineBuf.slice(nl + 1)
      if (!line.startsWith('{')) continue
      let msg: Record<string, unknown>
      try {
        msg = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue
      }
      if (typeof msg.id !== 'number') continue
      const wait = pending.get(msg.id)
      if (!wait) continue
      pending.delete(msg.id)
      const errObj = msg.error as { message?: string; code?: number } | undefined
      if (errObj && typeof errObj === 'object') {
        wait.reject(new Error(errObj.message || `ACP error ${String(errObj.code ?? '')}`))
      } else {
        wait.resolve((msg.result as Record<string, unknown> | undefined) ?? {})
      }
    }
  })
  child.on('error', (err) => failAll(err instanceof Error ? err : new Error(String(err))))
  child.on('close', () => failAll(new Error('agy acp closed')))

  const onAbort = (): void => {
    failAll(new Error('aborted'))
    killTree(child)
  }
  opts.signal?.addEventListener('abort', onAbort, { once: true })
  const timeoutMs = opts.timeoutMs ?? 12_000
  const timer = setTimeout(() => {
    failAll(new Error('timeout'))
    killTree(child)
  }, timeoutMs)
  timer.unref?.()

  const rpc = (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
    if (closed || !child.stdin) return Promise.reject(new Error('agy acp closed'))
    const id = nextId++
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      try {
        child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      } catch (err) {
        pending.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  try {
    const initRes = await rpc('initialize', { protocolVersion: 1, clientCapabilities: {} })
    if (!serverSupportsAcpTier(initRes)) return null

    const listRes = await rpc('session/list', { cwd }).catch(() => null)
    const sessions = Array.isArray(listRes?.sessions) ? listRes.sessions : []
    const first = sessions.find(
      (s): s is Record<string, unknown> =>
        s !== null && typeof s === 'object' && typeof (s as Record<string, unknown>).sessionId === 'string'
        && ((s as Record<string, unknown>).sessionId as string).trim() !== '',
    )
    if (first) {
      const targetSid = (first.sessionId as string).trim()
      const targetCwd = typeof first.cwd === 'string' && first.cwd.trim() !== '' ? first.cwd : cwd
      const resumed = await rpc('session/resume', { sessionId: targetSid, cwd: targetCwd, mcpServers: [] }).catch(() => null)
      if (resumed) {
        const sid = typeof resumed.sessionId === 'string' && resumed.sessionId !== '' ? resumed.sessionId : targetSid
        const tier = parseAcpPlanTier(resumed)
        await rpc('session/close', { sessionId: sid }).catch(() => undefined)
        if (tier !== undefined) return tier
      }
    }

    const created = await rpc('session/new', { cwd, mcpServers: [] })
    const createdSid = typeof created.sessionId === 'string' ? created.sessionId : ''
    const tier = parseAcpPlanTier(created)
    if (createdSid !== '') {
      await rpc('session/close', { sessionId: createdSid }).catch(() => undefined)
    }
    return tier ?? null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onAbort)
    failAll(new Error('closed'))
    try { child.stdin?.end() } catch { /* ignore */ }
    killTree(child)
  }
}

export interface ProbeCliPlanTierDeps {
  account: ManagedAccount
  bin: string | null | undefined
  agyVersion: string | null
  env: NodeJS.ProcessEnv
  preemptAutoUpdate: boolean
  skipUntil: Map<string, number>
  cliSlotHoldsAccount: (account: ManagedAccount) => Promise<boolean>
  prepareCliToken: (account: ManagedAccount, withSlotSync?: boolean) => Promise<boolean>
  readTier?: typeof readAgyAcpPlanTier
}

/**
 * Run `readAgyAcpPlanTier` with the exact same SSH-isolation vs Windows
 * credential-slot lock gating and per-account timeout cooldown as `/usage`.
 */
export async function probeCliPlanTierWithGate(deps: ProbeCliPlanTierDeps): Promise<AccountPlanTier | null> {
  const { account, bin, skipUntil } = deps
  if (!bin) return null
  if (Date.now() < (skipUntil.get(account.id) ?? 0)) return null
  const reader = deps.readTier ?? readAgyAcpPlanTier
  const isIsolated = Boolean(account.dir && !account.systemHome)
  if (isIsolated) {
    const canIsolateCli =
      supportsSshIsolation(deps.agyVersion) ||
      (process.platform !== 'win32' && account.quotaUnavailable?.reason === 'no_summary_access')
    if (!canIsolateCli) return null
    if (!(await deps.prepareCliToken(account, false))) return null
    const tier = await reader({ bin, env: deps.env, preemptAutoUpdate: deps.preemptAutoUpdate })
    if (tier === null) skipUntil.set(account.id, Date.now() + CLI_USAGE_TIMEOUT_RETRY_MS)
    else skipUntil.delete(account.id)
    return tier
  }

  let releaseMutex: (() => void) | null = null
  if (process.platform === 'win32') {
    try {
      releaseMutex = await credentialSlotMutex.acquire({
        timeoutMs: 4_000,
        pollMs: 500,
        shouldProceed: () => true,
      })
    } catch {
      return null
    }
  }
  try {
    if (!(await deps.cliSlotHoldsAccount(account))) return null
    if (!(await deps.prepareCliToken(account, true))) return null
    const tier = await reader({ bin, env: deps.env, preemptAutoUpdate: deps.preemptAutoUpdate })
    if (tier === null) skipUntil.set(account.id, Date.now() + CLI_USAGE_TIMEOUT_RETRY_MS)
    else skipUntil.delete(account.id)
    return tier
  } finally {
    releaseMutex?.()
  }
}
