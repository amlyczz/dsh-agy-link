// Active subscription-tier probe over `agy acp` (`_meta.antigravity.tier`).
//
// `agy -p /usage` and the Cloud Code quota endpoints omit the subscription tier
// on agy 1.5.15+ (Pro and Ultra return identical quota groups). `agy acp`
// advertises `agentCapabilities._meta.antigravity.tier: true` on `initialize` and
// attaches `_meta.antigravity.tier` to `session/resume`, `session/load`, and
// `session/new` without invoking `authenticate` (no browser popup).
import type { ChildProcess } from 'node:child_process'
import { tmpdir } from 'node:os'
import type { AccountPlanTier, ManagedAccount } from '../common/pool-types.ts'
import { parseAcpPlanTier } from '../common/plan-tier.ts'
import { spawnAcpChild } from '../features/acp/spawn.ts'
import { consoleOutputEncoding, makeLineDecoder } from '../runtime/agy/console.ts'
import { withAgyQuietEnv } from '../runtime/agy/env.ts'
import { prepareZeroMcpProbeEnv } from '../runtime/agy/probe-home.ts'
import { killTree } from '../runtime/agy/process.ts'
import { preemptAgyAutoUpdate } from './auto-updater.ts'
import { runWithCliSlotGate } from './cli-slot-gate.ts'

export interface ReadAgyAcpPlanTierOptions {
  bin: string
  env: NodeJS.ProcessEnv
  timeoutMs?: number
  signal?: AbortSignal
  preemptAutoUpdate?: boolean
  /** Called when `initialize` succeeds without `agentCapabilities._meta.antigravity.tier: true`. */
  onUnsupported?: () => void
}

function spawnAcpProbeChild(bin: string, cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
  // Reuse the shared ACP launcher and disable telemetry on probe-only runs.
  return spawnAcpChild({ bin, cwd }, ['acp', '--disable-telemetry'], env)
}

export function normalizeResumeCwd(cwd: string, platform: NodeJS.Platform): string {
  return platform === 'win32' && /^\/[A-Za-z]:[\\/]/.test(cwd) ? cwd.slice(1) : cwd
}

function serverSupportsAcpTier(initResult: Record<string, unknown>): boolean {
  const caps = (initResult.agentCapabilities ?? initResult.capabilities) as Record<string, unknown> | undefined
  if (!caps || typeof caps !== 'object') return false
  const meta = caps._meta as Record<string, unknown> | undefined
  if (!meta || typeof meta !== 'object') return false
  const agy = meta.antigravity as Record<string, unknown> | undefined
  return agy?.tier === true
}

function attachAcpProbeIo(child: ChildProcess): {
  rpc: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>
  failAll: (err: Error) => void
} {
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
  child.stdin?.on('error', () => { return })
  child.stderr?.on('data', () => { return })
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
      try { msg = JSON.parse(line) as Record<string, unknown> } catch { continue }
      if (typeof msg.id !== 'number') continue
      const wait = pending.get(msg.id)
      if (!wait) continue
      pending.delete(msg.id)
      const errObj = msg.error as { message?: string; code?: number } | undefined
      if (errObj && typeof errObj === 'object') wait.reject(new Error(errObj.message || `ACP error ${String(errObj.code ?? '')}`))
      else wait.resolve((msg.result as Record<string, unknown> | undefined) ?? {})
    }
  })
  child.on('error', (err) => failAll(err instanceof Error ? err : new Error(String(err))))
  child.on('close', () => failAll(new Error('agy acp closed')))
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
  return { rpc, failAll }
}

/**
 * Spawn one short-lived `agy acp` process and read `_meta.antigravity.tier`
 * via `initialize` → `session/list` → `session/resume` (or `session/new`) →
 * `session/close`. Never calls `authenticate`, never throws, never rejects.
 */
export async function readAgyAcpPlanTier(opts: ReadAgyAcpPlanTierOptions): Promise<AccountPlanTier | null> {
  if (opts.signal?.aborted) return null
  const cwd = tmpdir()
  const env = withAgyQuietEnv(prepareZeroMcpProbeEnv(opts.env))
  const isNode = /\.(?:m?js|cjs)$/i.test(opts.bin)
  if (opts.preemptAutoUpdate !== false && !isNode) preemptAgyAutoUpdate(env)
  let child: ChildProcess
  try {
    child = spawnAcpProbeChild(opts.bin, cwd, env)
  } catch {
    return null
  }
  const { rpc, failAll } = attachAcpProbeIo(child)
  const onAbort = (): void => { failAll(new Error('aborted')); killTree(child) }
  opts.signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => { failAll(new Error('timeout')); killTree(child) }, opts.timeoutMs ?? 12_000)
  timer.unref?.()
  try {
    const initRes = await rpc('initialize', { protocolVersion: 1, clientCapabilities: {} })
    if (!serverSupportsAcpTier(initRes)) { opts.onUnsupported?.(); return null }
    const listRes = await rpc('session/list', { cwd }).catch(() => null)
    const sessions = Array.isArray(listRes?.sessions) ? listRes.sessions : []
    const first = sessions.find(
      (s): s is Record<string, unknown> =>
        s !== null && typeof s === 'object' && typeof (s as Record<string, unknown>).sessionId === 'string'
        && ((s as Record<string, unknown>).sessionId as string).trim() !== '',
    )
    if (first) {
      const targetSid = (first.sessionId as string).trim()
      const targetCwd = typeof first.cwd === 'string' && first.cwd.trim() !== '' ? normalizeResumeCwd(first.cwd, process.platform) : cwd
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
    if (createdSid !== '') await rpc('session/close', { sessionId: createdSid }).catch(() => undefined)
    return tier ?? null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onAbort)
    failAll(new Error('closed'))
    try { child.stdin?.end() } catch { killTree(child); return null }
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
  poolDir?: string
  readTier?: typeof readAgyAcpPlanTier
  onUnsupported?: () => void
  /** Called ONLY when an actual ACP probe ran and returned `null` (never on gate skips / lock contention / missing binary). */
  onProbeFailed?: () => void
}

/**
 * Run `readAgyAcpPlanTier` with the exact same SSH-isolation vs Windows
 * credential-slot lock gating and per-account timeout cooldown as `/usage`.
 */
export async function probeCliPlanTierWithGate(deps: ProbeCliPlanTierDeps): Promise<AccountPlanTier | null> {
  const reader = deps.readTier ?? readAgyAcpPlanTier
  let attempted = false
  const tier = await runWithCliSlotGate({
    account: deps.account,
    bin: deps.bin,
    agyVersion: deps.agyVersion,
    holder: 'acp-tier-probe',
    skipUntil: deps.skipUntil,
    poolDir: deps.poolDir,
    cliSlotHoldsAccount: deps.cliSlotHoldsAccount,
    prepareCliToken: deps.prepareCliToken,
    run: () => {
      attempted = true
      return reader({
        bin: deps.bin!,
        env: deps.env,
        preemptAutoUpdate: deps.preemptAutoUpdate,
        ...(deps.onUnsupported ? { onUnsupported: deps.onUnsupported } : {}),
      })
    },
  })
  if (attempted && tier === null) deps.onProbeFailed?.()
  return tier
}
