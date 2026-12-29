// Single-attempt execution helpers for `runAgyOnce` (extracted from src/host/oneshot.ts).
import { type AgyEvent, type PluginConfig } from '../common/types.ts'
import { isGeminiKeyAccountId, type ManagedAccount, type ModelFamily, type RouteTier } from '../common/pool-types.ts'
import { isGeminiApiKeyCompatibleModel } from '../common/routing-types.ts'
import { resolveWaterfallRoute } from '../domain/accounts/waterfall.ts'
import { parseEffortUnsupported } from '../provider/effort-policy.ts'
import { supportsSshIsolation } from '../runtime/agy/env.ts'
import { StreamJsonParser } from '../runtime/agy/parser.ts'
import { buildAgyEnv } from '../runtime/net/account-env.ts'
import {
  AbortedWaitError,
  PrimaryIdentityTransientError,
  SlotUnavailableError,
  WaitTimeoutError,
  acquireCredentialSlot,
} from './credential-slot.ts'
import type { GeminiKeyPoolManager } from './gemini-key-pool.ts'
import type { AccountPoolManager } from './pool.ts'
import {
  settleOneShotAttemptFailure,
  settleSlotUnavailable,
  type OneShotResult,
  type SingleOneShotAttemptOutcome,
} from './run-settlement.ts'
import { buildStreamInputLine, ensureIsolatedKeychain, shouldUsePromptStdin, startAgyProcess } from './runner.ts'
import { detectSystemProxy } from './wincred.ts'

export interface OneShotDeps {
  cfg: () => PluginConfig
  bin: () => string | null
  pool?: () => AccountPoolManager | undefined
  geminiKeys?: () => GeminiKeyPoolManager | undefined
  agyVersion?: () => string | null
  resolveAgyVersion?: () => Promise<string | null>
  acquire?: (signal?: AbortSignal) => Promise<() => void>
  /** Test seam; defaults to the real `acquireCredentialSlot` outside node:test. */
  acquireSlot?: typeof acquireCredentialSlot
  log?: (msg: string) => void
  effortUnsupported?: () => readonly string[]
  onEffortUnsupported?: (model: string) => void
}

export function oneshotEnv(cfg: PluginConfig, account?: ManagedAccount): NodeJS.ProcessEnv {
  return buildAgyEnv({ ...(account === undefined ? {} : { account }), cfg, telemetryFlags: cfg.disableTelemetry })
}

export function shouldAcquireOneShotSlot(opts: {
  platform: NodeJS.Platform
  account: ManagedAccount | undefined
  agyVersion: string | null
}): boolean {
  if (opts.platform !== 'win32' || !opts.account) return false
  if (isGeminiKeyAccountId(opts.account.id)) return false
  if (opts.account.dir && !opts.account.systemHome && supportsSshIsolation(opts.agyVersion)) return false
  return true
}

export interface OneShotRoutePick {
  account: ManagedAccount | undefined
  routeTier: RouteTier
}

export function selectOneShotRoute(opts: {
  cfg: PluginConfig
  pool: AccountPoolManager | undefined
  geminiKeys: GeminiKeyPoolManager | undefined
  family: ModelFamily
  effectiveModel: string
  avoidAccounts: ReadonlySet<string>
  triedTierSlots: Set<string>
  lastError: string
  totalDurationMs: number
}): { ok: true; value: OneShotRoutePick } | { ok: false; result: OneShotResult } {
  const { cfg, pool, geminiKeys, family, effectiveModel, avoidAccounts, triedTierSlots, lastError, totalDurationMs } = opts
  const useUnifiedManual = cfg.authMode === 'pool_fallback' && cfg.poolSelectionPolicy === 'manual_order'
  const modelArg = effectiveModel || undefined
  const l1Pick = pool
    ? () => {
        const picked = avoidAccounts.size > 0 && typeof pool.findAccount === 'function'
          ? pool.findAccount(family, modelArg, undefined, [...avoidAccounts]) ?? undefined
          : pool.selectAccount(family, modelArg) ?? undefined
        return picked && !avoidAccounts.has(picked.id) ? picked : undefined
      }
    : undefined
  const decision = resolveWaterfallRoute({
    cfg,
    ...(pool && cfg.authMode !== 'gemini_api_key' ? { poolData: pool.getPoolData(), poolSource: pool } : {}),
    ...(geminiKeys ? { keyPool: geminiKeys.getPool() } : {}),
    family,
    model: effectiveModel,
    avoidAccountIds: [...avoidAccounts],
    ...(!useUnifiedManual && l1Pick !== undefined ? { l1PickOverride: l1Pick } : {}),
  })
  if (decision.kind !== 'selected') {
    return {
      ok: false,
      result: {
        ok: false,
        text: '',
        conversationId: null,
        error: lastError || (cfg.authMode === 'gemini_api_key'
          ? 'All configured Gemini API keys are currently unavailable (cooling down, invalid, or disabled)'
          : 'All Antigravity accounts are currently unavailable (cooling down, quota exhausted, or disabled)'),
        durationMs: totalDurationMs,
      },
    }
  }
  let account: ManagedAccount | undefined
  if (decision.tier === 'gemini_api_key') {
    geminiKeys?.markActive(decision.key.id)
    account = geminiKeys?.buildAccountForKey(decision.key, cfg.proxyUrl)
  } else {
    account = decision.account
    if (decision.tier === 'pool_credits') pool?.markCreditsAccountActive?.(decision.account.id)
  }
  const slotKey = `${decision.tier}:${account?.id ?? ''}`
  if (!account || triedTierSlots.has(slotKey)) {
    return {
      ok: false,
      result: {
        ok: false,
        text: '',
        conversationId: null,
        error: lastError || 'All Antigravity accounts are currently unavailable (cooling down, quota exhausted, or disabled)',
        durationMs: totalDurationMs,
      },
    }
  }
  triedTierSlots.add(slotKey)
  return { ok: true, value: { account, routeTier: decision.tier } }
}

export function validateOneShotKeyMode(
  cfg: PluginConfig,
  effectiveModel: string,
  hasEnabledKeys: boolean,
): string | null {
  if (cfg.authMode !== 'gemini_api_key') return null
  if (!isGeminiApiKeyCompatibleModel(effectiveModel)) {
    return `Model "${effectiveModel}" is not supported on Gemini Developer API keys (only Gemini models are compatible). Switch authMode or choose a Gemini model.`
  }
  if (!hasEnabledKeys) {
    return 'No enabled Gemini API Key is configured — add or enable a key via /agy gemini-key add <key> or the console.'
  }
  return null
}

async function acquireOneShotLease(opts: {
  deps: OneShotDeps
  cfg: PluginConfig
  pool?: AccountPoolManager
  account?: ManagedAccount
  routeTier: RouteTier
  family: ModelFamily
  model?: string
  canRetry: boolean
  signal?: AbortSignal
}): Promise<{ ok: true; releaseSem?: () => void; slotLease?: { release(): void } } | { ok: false; outcome: SingleOneShotAttemptOutcome }> {
  const { deps, cfg, pool, account, routeTier, family, model, canRetry, signal } = opts
  const accountTag = account ? { accountId: account.id } : {}
  let releaseSem: (() => void) | undefined
  try {
    if (deps.acquire) releaseSem = await deps.acquire(signal)
    const slotAcquirer = deps.acquireSlot ?? (process.env.NODE_TEST_CONTEXT === undefined ? acquireCredentialSlot : undefined)
    let agyVer = deps.agyVersion?.() ?? null
    if (process.platform === 'win32' && account?.dir && !account.systemHome && agyVer === null && deps.resolveAgyVersion) {
      agyVer = await deps.resolveAgyVersion().catch(() => null)
    }
    if (slotAcquirer && pool && account && shouldAcquireOneShotSlot({ platform: process.platform, account, agyVersion: agyVer })) {
      const slotLease = await slotAcquirer(account, pool, {
        baseDir: pool.dir,
        proxyUrl: account.proxyUrl || cfg.proxyUrl || detectSystemProxy() || undefined,
        log: deps.log,
        signal,
        dispatchTimeoutMs: cfg.dispatchTimeoutMinutes > 0 ? cfg.dispatchTimeoutMinutes * 60_000 : 60_000,
        parallel: cfg.parallelSameAccount,
        respectExternalSignIn: cfg.respectExternalSignIn,
      })
      return { ok: true, ...(releaseSem ? { releaseSem } : {}), slotLease }
    }
    return { ok: true, ...(releaseSem ? { releaseSem } : {}) }
  } catch (e) {
    releaseSem?.()
    if (e instanceof AbortedWaitError || signal?.aborted) {
      return { ok: false, outcome: { kind: 'done', result: { ok: false, text: '', conversationId: null, ...accountTag, error: 'aborted', durationMs: 0 } } }
    }
    if (e instanceof WaitTimeoutError) {
      return { ok: false, outcome: { kind: 'done', result: { ok: false, text: '', conversationId: null, ...accountTag, error: 'timed out waiting for agy credential slot', durationMs: 0 } } }
    }
    if (e instanceof PrimaryIdentityTransientError && canRetry) return { ok: false, outcome: { kind: 'retry', error: e.message, durationMs: 0 } }
    if (e instanceof SlotUnavailableError) {
      if (pool && account) {
        if (routeTier === 'pool_free') settleSlotUnavailable(pool, account, family, model, e)
        else if (routeTier === 'pool_credits') pool.recordCreditsFailure(account.id, e.message, { advanceOnly: true, useG1CreditsGlobal: cfg.useG1Credits, family })
        if (canRetry) return { ok: false, outcome: { kind: 'retry', error: e.message, durationMs: 0 } }
      }
      return { ok: false, outcome: { kind: 'done', result: { ok: false, text: '', conversationId: null, ...accountTag, error: e.message, durationMs: 0 } } }
    }
    return { ok: false, outcome: { kind: 'done', result: { ok: false, text: '', conversationId: null, ...accountTag, error: e instanceof Error ? e.message : String(e), durationMs: 0 } } }
  }
}

export async function runSingleOneShotAttempt(opts: {
  deps: OneShotDeps
  cfg: PluginConfig
  bin: string
  baseArgs: readonly string[]
  prompt: string
  conversationId?: string
  cwd?: string
  hasSchema: boolean
  effort?: string
  timeoutMs: number
  signal?: AbortSignal
  pool?: AccountPoolManager
  geminiKeys?: GeminiKeyPoolManager
  account?: ManagedAccount
  routeTier: RouteTier
  family: ModelFamily
  model?: string
  canRetry: boolean
  onEvent?: (ev: AgyEvent) => void
  onAttemptStart?: () => void
}): Promise<SingleOneShotAttemptOutcome> {
  const { deps, cfg, bin, baseArgs, prompt, conversationId: reqCid, cwd, hasSchema, effort, timeoutMs, signal, pool, geminiKeys, account, routeTier, family, model, canRetry, onEvent, onAttemptStart } = opts
  const accountTag = account ? { accountId: account.id } : {}
  const args = [...baseArgs]
  if (reqCid && reqCid.trim() !== '') args.push('--conversation', reqCid.trim())
  args.push('-p', prompt)
  let stdinPayload: string | undefined
  if (shouldUsePromptStdin(args)) {
    args.splice(args.length - 2, 2)
    args.push('--input-format', 'stream-json')
    stdinPayload = buildStreamInputLine(prompt)
  }
  const lease = await acquireOneShotLease({
    deps, cfg, routeTier, family, canRetry,
    ...(pool ? { pool } : {}), ...(account ? { account } : {}),
    ...(model !== undefined ? { model } : {}), ...(signal ? { signal } : {}),
  })
  if (!lease.ok) return lease.outcome
  try {
    if (account && account.dir && !isGeminiKeyAccountId(account.id)) ensureIsolatedKeychain(account.dir)
    const parser = new StreamJsonParser()
    let streamedText = '', prevWasStepText = false, resultText = '', structuredOutputText = ''
    let resultOk: boolean | null = null, resultError: string | undefined, conversationId: string | null = null
    const toolErrors: string[] = []
    const handleEv = (ev: ReturnType<StreamJsonParser['feed']>[number]) => {
      onEvent?.(ev)
      if (ev.kind === 'init' && ev.conversationId) conversationId = ev.conversationId
      if (ev.kind === 'step' && ev.stepKind === 'text' && ev.text !== '') {
        if (ev.fragment) { streamedText += ev.text; prevWasStepText = false }
        else {
          if (streamedText !== '' && prevWasStepText && !streamedText.endsWith('\n')) streamedText += '\n'
          streamedText += ev.text; prevWasStepText = true
        }
      }
      if (ev.kind === 'step' && ev.tool?.error && toolErrors.length < 4) {
        const msg = `${ev.tool.name}: ${ev.tool.error}`
        if (!toolErrors.includes(msg)) toolErrors.push(msg)
      }
      if (ev.kind === 'result') {
        if (ev.conversationId !== '') conversationId = ev.conversationId
        resultOk = ev.ok; resultText = ev.response; resultError = ev.error
        const rawObj = ev.raw as { result?: { structured_output?: unknown }; structured_output?: unknown } | undefined
        const so = rawObj?.result?.structured_output ?? rawObj?.structured_output
        if (so !== undefined && so !== null) structuredOutputText = typeof so === 'string' ? so.trim() : JSON.stringify(so)
      }
    }
    onAttemptStart?.()
    const proc = startAgyProcess({
      bin, args, cwd, timeoutMs, signal, env: oneshotEnv(cfg, account), stdinPayload,
      stderrKeepalive: true, preemptAutoUpdate: cfg.suppressAgyAutoUpdate,
      reaper: cfg.agyReaper, idleKillMs: cfg.agyIdleKillMs,
      onLine: (line) => { for (const ev of parser.feed(line + '\n')) handleEv(ev) },
    })
    const outcome = await proc.outcome
    for (const ev of parser.flush()) handleEv(ev)
    if (outcome.aborted) return { kind: 'done', result: { ok: false, text: '', conversationId, ...accountTag, error: 'aborted', durationMs: outcome.durationMs } }
    if (outcome.timedOut) return { kind: 'done', result: { ok: false, text: '', conversationId, ...accountTag, error: 'timed out after ' + timeoutMs + 'ms', durationMs: outcome.durationMs } }
    const joined = streamedText.trim(), trimmedResult = resultText.trim()
    const text = hasSchema
      ? (structuredOutputText !== '' ? structuredOutputText : (trimmedResult !== '' ? trimmedResult : joined))
      : (joined !== '' ? joined : resultText)
    const rawErr = [resultError, parser.stats.lastResultError, outcome.stderrTail, resultOk === false ? resultText : '']
      .filter((s): s is string => typeof s === 'string' && s.trim() !== '').join(' ').trim()
    const failure = settleOneShotAttemptFailure({
      cfg, ...(pool ? { pool } : {}), ...(geminiKeys ? { geminiKeys } : {}), ...(account ? { account } : {}),
      routeTier, family, ...(model !== undefined ? { model } : {}), canRetry, conversationId, durationMs: outcome.durationMs,
      rawErr, resultText, resultOk, ...(resultError !== undefined ? { resultError } : {}), text,
      sawAuthFailure: parser.stats.sawAuthFailure, effortRefusedModel: effort ? parseEffortUnsupported(rawErr) : null,
    })
    if (failure !== null) return failure
    if (outcome.code !== 0 && text === '') {
      const detail = (parser.stats.lastResultError ?? '') || (outcome.stderrTail.trim() !== '' ? outcome.stderrTail.trim().slice(-300) : toolErrors.join('; '))
      return { kind: 'done', result: { ok: false, text: '', conversationId, ...accountTag, error: 'agy exited with code ' + outcome.code + (detail ? ': ' + detail : ''), durationMs: outcome.durationMs } }
    }
    if (text !== '') {
      if (routeTier === 'gemini_api_key') geminiKeys?.recordSuccess(account?.id ?? '')
      else if (routeTier === 'pool_credits') pool?.recordCreditsSuccess(account?.id ?? '')
      else if (pool && account) pool.recordSuccess(account.id, family)
      return { kind: 'done', result: { ok: true, text, conversationId, ...accountTag, durationMs: outcome.durationMs } }
    }
    return { kind: 'done', result: { ok: false, text: '(no output)', conversationId, ...accountTag, error: rawErr || toolErrors.join('; ') || `agy returned empty output (exit code ${outcome.code})`, durationMs: outcome.durationMs } }
  } finally {
    lease.slotLease?.release()
    lease.releaseSem?.()
  }
}
