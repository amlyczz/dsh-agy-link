// One-shot text runner shared by the agy_ask tool: spawn agy, collect the
// final response text (streamed text steps, else the result envelope), and
// surface the conversation id so the caller can continue later.
import {
  sleepWithAbort,
  transientRetryDelayMs,
  type AgyEvent,
  type PluginConfig,
} from '../common/types.ts'
import { resolveGatewayConfig, type GatewayPoolLike } from '../common/gateway.ts'
import {
  isVirtualNonOAuthAccountId,
  modelFamilyOf,
  type ManagedAccount,
  type ModelFamily,
  type RouteTier,
} from '../common/pool-types.ts'
import { isGeminiApiKeyCompatibleModel } from '../common/routing-types.ts'
import { resolveWaterfallRoute } from '../domain/accounts/waterfall.ts'
import { defaultGatewayState } from '../domain/gateway/selection.ts'
import { buildGatewayAccount } from './gateway-store.ts'
import type { AccountPoolManager } from './pool.ts'
import type { GeminiKeyPoolManager } from './gemini-key-pool.ts'
import {
  AbortedWaitError,
  PrimaryIdentityTransientError,
  SlotUnavailableError,
  WaitTimeoutError,
  acquireCredentialSlot,
} from './credential-slot.ts'
import { detectSystemProxy } from './wincred.ts'
import { StreamJsonParser } from './parser.ts'
import {
  ensureIsolatedKeychain,
  startAgyProcess,
  buildStreamInputLine,
  shouldUsePromptStdin,
  stripNulBytes,
} from './runner.ts'
import { supportsSshIsolation } from '../runtime/agy/env.ts'
import { buildAgyEnv } from '../runtime/net/account-env.ts'
import { parseEffortUnsupported, sameModelId } from '../provider/effort-policy.ts'
import {
  settleOneShotAttemptFailure,
  settleSlotUnavailable,
  type OneShotResult,
  type SingleOneShotAttemptOutcome,
} from './run-settlement.ts'
import { resolveEffectiveAgySettings } from '../provider/attempt-settings.ts'
import { parsePrintTimeoutMinutes } from '../common/config.ts'
import { prepareOneShotCwdAndPrompt, schemaArgs } from './oneshot-files.ts'

export { inlineFiles, resolveDirectoryChain, resolveSpawnCwd, schemaArgs } from './oneshot-files.ts'
export type { OneShotResult } from './run-settlement.ts'

/**
 * Environment for one `agy -p` one-shot run (ask tool, title, translation
 * helpers, quota probes).
 *
 * One-shots used to build the environment without `telemetryFlags`, which made
 * `buildAgyEnv` DELETE `DO_NOT_TRACK` / `DISABLE_TELEMETRY` /
 * `GOOGLE_CLOUD_DISABLE_TELEMETRY` / `ANTIGRAVITY_DISABLE_TELEMETRY` — even
 * though `disableTelemetry` defaults to true. agy's built-in Clearcut client
 * then uploads session traces to `play.googleapis.com`; on a host with a
 * constrained uplink its 30 s timeout plus a fixed 5 s retry (no backoff, no
 * retry cap, head-of-line batch never dropped) turns that into an unbounded
 * retransmission loop that saturates egress and slows the real model endpoint.
 * Every other spawn path (attempt / ACP / warmup / host services) already passes
 * the flag, so this closes the last gap.
 */
export function oneshotEnv(cfg: PluginConfig, account?: ManagedAccount): NodeJS.ProcessEnv {
  return buildAgyEnv({ ...(account === undefined ? {} : { account }), cfg, telemetryFlags: cfg.disableTelemetry })
}

export interface OneShotDeps {
  cfg: () => PluginConfig
  bin: () => string | null
  pool?: () => AccountPoolManager | undefined
  geminiKeys?: () => GeminiKeyPoolManager | undefined
  gateway?: () => GatewayPoolLike | undefined
  agyVersion?: () => string | null
  resolveAgyVersion?: () => Promise<string | null>
  acquire?: (signal?: AbortSignal) => Promise<() => void>
  /** Test seam; defaults to the real `acquireCredentialSlot` outside node:test. */
  acquireSlot?: typeof acquireCredentialSlot
  log?: (msg: string) => void
  effortUnsupported?: () => readonly string[]
  onEffortUnsupported?: (model: string) => void
}

/** True when a one-shot invocation must acquire the shared Windows credential slot. */
export function shouldAcquireOneShotSlot(opts: {
  platform: NodeJS.Platform
  account: ManagedAccount | undefined
  agyVersion: string | null
}): boolean {
  if (opts.platform !== 'win32' || !opts.account) return false
  if (isVirtualNonOAuthAccountId(opts.account.id)) return false
  if (opts.account.dir && !opts.account.systemHome && supportsSshIsolation(opts.agyVersion)) {
    return false
  }
  return true
}

async function runSingleOneShotAttempt(opts: {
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
  geminiKeys?: GeminiKeyPoolManager; gateway?: GatewayPoolLike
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

  let releaseSem: (() => void) | undefined
  let slotLease: { release(): void } | undefined
  try {
    try {
      if (deps.acquire) releaseSem = await deps.acquire(signal)
      const slotAcquirer =
        deps.acquireSlot
        ?? (process.env.NODE_TEST_CONTEXT === undefined ? acquireCredentialSlot : undefined)
      let agyVer = deps.agyVersion?.() ?? null
      if (process.platform === 'win32' && account?.dir && !account.systemHome && agyVer === null && deps.resolveAgyVersion) {
        agyVer = await deps.resolveAgyVersion().catch(() => null)
      }
      if (
        slotAcquirer
        && pool
        && account
        && shouldAcquireOneShotSlot({
          platform: process.platform,
          account,
          agyVersion: agyVer,
        })
      ) {
        slotLease = await slotAcquirer(account, pool, {
          baseDir: pool.dir,
          proxyUrl: account.proxyUrl || cfg.proxyUrl || detectSystemProxy() || undefined,
          log: deps.log,
          signal,
          dispatchTimeoutMs: cfg.dispatchTimeoutMinutes > 0 ? cfg.dispatchTimeoutMinutes * 60_000 : 60_000,
          parallel: cfg.parallelSameAccount,
          respectExternalSignIn: cfg.respectExternalSignIn,
        })
      }
    } catch (e) {
      if (e instanceof AbortedWaitError || signal?.aborted) {
        return { kind: 'done', result: { ok: false, text: '', conversationId: null, ...accountTag, error: 'aborted', durationMs: 0 } }
      }
      if (e instanceof WaitTimeoutError) {
        return { kind: 'done', result: { ok: false, text: '', conversationId: null, ...accountTag, error: 'timed out waiting for agy credential slot', durationMs: 0 } }
      }
      if (e instanceof PrimaryIdentityTransientError && canRetry) return { kind: 'retry', error: e.message, durationMs: 0 }
      if (e instanceof SlotUnavailableError) {
        if (pool && account) {
          if (routeTier === 'pool_free') settleSlotUnavailable(pool, account, family, model, e)
          else if (routeTier === 'pool_credits') {
            pool.recordCreditsFailure(account.id, e.message, { advanceOnly: true, useG1CreditsGlobal: cfg.useG1Credits, family })
          }
          if (canRetry) return { kind: 'retry', error: e.message, durationMs: 0 }
        }
        return { kind: 'done', result: { ok: false, text: '', conversationId: null, ...accountTag, error: e.message, durationMs: 0 } }
      }
      return { kind: 'done', result: { ok: false, text: '', conversationId: null, ...accountTag, error: e instanceof Error ? e.message : String(e), durationMs: 0 } }
    }

    if (account && account.dir && !isVirtualNonOAuthAccountId(account.id)) ensureIsolatedKeychain(account.dir)

    const parser = new StreamJsonParser()
    let streamedText = ''
    let prevWasStepText = false
    let resultText = ''
    let structuredOutputText = ''
    let resultOk: boolean | null = null
    let resultError: string | undefined
    let conversationId: string | null = null
    const toolErrors: string[] = []
    const appendTextEv = (text: string, fragment?: boolean) => {
      if (text === '') return
      if (fragment) {
        streamedText += text
        prevWasStepText = false
      } else {
        if (streamedText !== '' && prevWasStepText && !streamedText.endsWith('\n')) {
          streamedText += '\n'
        }
        streamedText += text
        prevWasStepText = true
      }
    }
    const handleEv = (ev: ReturnType<StreamJsonParser['feed']>[number]) => {
      onEvent?.(ev)
      if (ev.kind === 'init' && ev.conversationId) conversationId = ev.conversationId
      if (ev.kind === 'step' && ev.stepKind === 'text') appendTextEv(ev.text, ev.fragment)
      if (ev.kind === 'step' && ev.tool?.error && toolErrors.length < 4) {
        const msg = `${ev.tool.name}: ${ev.tool.error}`
        if (!toolErrors.includes(msg)) toolErrors.push(msg)
      }
      if (ev.kind === 'result') {
        if (ev.conversationId !== '') conversationId = ev.conversationId
        resultOk = ev.ok
        resultText = ev.response
        resultError = ev.error
        const rawObj = ev.raw as { result?: { structured_output?: unknown }; structured_output?: unknown } | undefined
        const so = rawObj?.result?.structured_output ?? rawObj?.structured_output
        if (so !== undefined && so !== null) {
          structuredOutputText = typeof so === 'string' ? so.trim() : JSON.stringify(so)
        }
      }
    }
    onAttemptStart?.()
    const proc = startAgyProcess({
      bin,
      args,
      cwd,
      timeoutMs,
      signal,
      env: oneshotEnv(cfg, account),
      stdinPayload,
      stderrKeepalive: true,
      preemptAutoUpdate: cfg.suppressAgyAutoUpdate,
      reaper: cfg.agyReaper,
      idleKillMs: cfg.agyIdleKillMs,
      onLine: (line) => {
        for (const ev of parser.feed(line + '\n')) handleEv(ev)
      },
    })
    const outcome = await proc.outcome
    for (const ev of parser.flush()) handleEv(ev)

    if (outcome.aborted) {
      return { kind: 'done', result: { ok: false, text: '', conversationId, ...accountTag, error: 'aborted', durationMs: outcome.durationMs } }
    }
    if (outcome.timedOut) {
      return { kind: 'done', result: { ok: false, text: '', conversationId, ...accountTag, error: 'timed out after ' + timeoutMs + 'ms', durationMs: outcome.durationMs } }
    }

    const joined = streamedText.trim()
    const trimmedResult = resultText.trim()
    const text = hasSchema
      ? (structuredOutputText !== '' ? structuredOutputText : (trimmedResult !== '' ? trimmedResult : joined))
      : (joined !== '' ? joined : resultText)
    const rawErr = [
      resultError,
      parser.stats.lastResultError,
      outcome.stderrTail,
      resultOk === false ? resultText : '',
    ]
      .filter((s): s is string => typeof s === 'string' && s.trim() !== '')
      .join(' ')
      .trim()

    const failure = settleOneShotAttemptFailure({
      cfg,
      ...(pool !== undefined ? { pool } : {}),
      ...(geminiKeys !== undefined ? { geminiKeys } : {}), ...(opts.gateway !== undefined ? { gateway: opts.gateway } : {}),
      ...(account !== undefined ? { account } : {}),
      routeTier,
      family,
      ...(model !== undefined ? { model } : {}),
      canRetry,
      conversationId,
      durationMs: outcome.durationMs,
      rawErr,
      resultText,
      resultOk,
      ...(resultError !== undefined ? { resultError } : {}),
      text,
      sawAuthFailure: parser.stats.sawAuthFailure,
      effortRefusedModel: effort ? parseEffortUnsupported(rawErr) : null,
    })
    if (failure !== null) return failure

    if (outcome.code !== 0 && text === '') {
      const envelopeError = parser.stats.lastResultError ?? ''
      const detail = envelopeError !== ''
        ? envelopeError
        : (outcome.stderrTail.trim() !== '' ? outcome.stderrTail.trim().slice(-300) : toolErrors.join('; '))
      return { kind: 'done', result: { ok: false, text: '', conversationId, ...accountTag, error: 'agy exited with code ' + outcome.code + (detail ? ': ' + detail : ''), durationMs: outcome.durationMs } }
    }
    if (text !== '') {
      if (routeTier === 'llm_gateway') opts.gateway?.recordSuccess()
      else if (routeTier === 'gemini_api_key') geminiKeys?.recordSuccess(account?.id ?? '')
      else if (routeTier === 'pool_credits') pool?.recordCreditsSuccess(account?.id ?? '')
      else if (pool && account) pool.recordSuccess(account.id, family)
      return { kind: 'done', result: { ok: true, text, conversationId, ...accountTag, durationMs: outcome.durationMs } }
    }
    const emptyDetail = rawErr || toolErrors.join('; ') || `agy returned empty output (exit code ${outcome.code})`
    return { kind: 'done', result: { ok: false, text: '(no output)', conversationId, ...accountTag, error: emptyDetail, durationMs: outcome.durationMs } }
  } finally {
    slotLease?.release()
    releaseSem?.()
  }
}

export async function runAgyOnce(
  deps: OneShotDeps,
  req: {
    prompt: string
    model?: string
    effort?: string
    mode?: string
    cwd?: string
    disableSlashCommands?: boolean
    timeoutMs?: number
    signal?: AbortSignal
    readPaths?: readonly string[]
    schema?: unknown
    agent?: string
    sandbox?: boolean
    agySettings?: string
    conversationId?: string
    onEvent?: (ev: AgyEvent) => void
    onAttemptStart?: () => void
  },
): Promise<OneShotResult> {
  const cfg = deps.cfg()
  const bin = deps.bin()
  if (!bin) return { ok: false, text: '', conversationId: null, error: 'agy binary not found', durationMs: 0 }
  const timeoutMs = req.timeoutMs ?? cfg.timeoutMs
  // The CLI --print-timeout is its own budget (default 60m), decoupled from the
  // in-process idle timeout; an explicit request budget still wins.
  let printTimeoutMins = req.timeoutMs !== undefined
    ? Math.max(1, Math.ceil(req.timeoutMs / 60_000))
    : parsePrintTimeoutMinutes(cfg.printTimeout, cfg.printTimeoutMs, 60)
  if (req.timeoutMs === undefined && cfg.maxTurnMinutes > 0 && printTimeoutMins > cfg.maxTurnMinutes) {
    printTimeoutMins = cfg.maxTurnMinutes
  }
  const baseArgs: string[] = [
    '--output-format', 'stream-json',
    '--print-timeout', `${printTimeoutMins}m`,
  ]
  const mode = (req.mode ?? cfg.permissionMode).trim()
  if (mode === 'skip') baseArgs.push('--dangerously-skip-permissions')
  else if (mode !== '' && mode !== 'default') baseArgs.push('--mode', mode)
  if (req.disableSlashCommands === true) baseArgs.push('--disable-slash-commands')
  if (req.sandbox ?? cfg.sandbox) baseArgs.push('--sandbox')
  const agent = (req.agent ?? cfg.agent).trim()
  if (agent !== '') baseArgs.push('--agent', agent)
  const effectiveModel = (req.model ?? cfg.defaultModel ?? '').trim()
  const rawAgySettings = (req.agySettings ?? cfg.agySettings).trim()
  if (effectiveModel !== '') baseArgs.push('--model', effectiveModel)

  let activeEffort = (req.effort ?? '').trim()
  if (activeEffort !== '' && effectiveModel !== '') {
    const learned = deps.effortUnsupported?.() ?? []
    if (learned.some((m) => m !== '' && sameModelId(m, effectiveModel))) activeEffort = ''
  }

  const prepared = await prepareOneShotCwdAndPrompt(req.prompt, req.cwd, cfg.workspaceRoot, req.readPaths)
  if (!prepared.ok) return { ok: false, text: '', conversationId: null, error: prepared.error, durationMs: 0 }
  const effectiveCwd = prepared.cwd
  const prompt = stripNulBytes(prepared.prompt)

  if (cfg.authMode === 'gemini_api_key' && !isGeminiApiKeyCompatibleModel(effectiveModel)) {
    return {
      ok: false,
      text: '',
      conversationId: null,
      error: `Model "${effectiveModel}" is not supported on Gemini Developer API keys (only Gemini models are compatible). Switch authMode or choose a Gemini model.`,
      durationMs: 0,
    }
  }

  const pool = deps.pool?.()
  const geminiKeys = deps.geminiKeys?.()
  const gateway = deps.gateway?.()
  const gwState = gateway ? gateway.getState() : defaultGatewayState()
  const gwCfg = gateway ? gateway.resolveConfig(cfg) : resolveGatewayConfig(cfg)
  const family = modelFamilyOf(effectiveModel || 'gemini')
  const hasOAuthAccounts = pool ? pool.getAccounts().length > 0 : false
  const hasEnabledKeys = geminiKeys ? geminiKeys.hasEnabledKey() : false
  if (cfg.authMode === 'gemini_api_key' && !hasEnabledKeys) {
    return { ok: false, text: '', conversationId: null, error: 'No enabled Gemini API Key is configured — add or enable a key via /agy gemini-key add <key> or the console.', durationMs: 0 }
  }
  const pooledRouting = cfg.authMode === 'llm_gateway' || cfg.authMode === 'gateway_fallback' || cfg.authMode === 'gemini_api_key' || hasOAuthAccounts || (cfg.authMode === 'pool_fallback' && hasEnabledKeys)
  const oauthEnabledCount = pool ? pool.getAccounts().filter((a) => a.enabled).length : 0
  const keyEnabledCount = geminiKeys ? geminiKeys.getPool().keys.filter((k) => k.enabled).length : 0
  const maxAttempts = pooledRouting ? Math.min(Math.max(1, oauthEnabledCount * 2 + keyEnabledCount + (gwCfg.configured ? 1 : 0)), 24) : 1
  const avoidAccounts = new Set<string>()
  const triedTierSlots = new Set<string>()
  let totalDurationMs = 0
  let lastError = ''
  let effortRetried = false
  let transientRetries = 0
  const hasSchema = req.schema !== undefined && req.schema !== null

  let cleanup: (() => Promise<void>) | null = null
  try {
    if (hasSchema) {
      const sa = await schemaArgs(req.schema)
      baseArgs.push(...sa.args)
      cleanup = sa.cleanup
    }

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (req.signal?.aborted) {
        return { ok: false, text: '', conversationId: null, error: 'aborted', durationMs: totalDurationMs }
      }
      let account: ManagedAccount | undefined
      let routeTier: RouteTier = 'pool_free'
      if (pooledRouting) {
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
          ...(pool && cfg.authMode !== 'gemini_api_key' && cfg.authMode !== 'llm_gateway' ? { poolData: pool.getPoolData(), poolSource: pool } : {}),
          ...(geminiKeys ? { keyPool: geminiKeys.getPool() } : {}), gatewayState: gwState, gatewayConfig: gwCfg,
          family,
          model: effectiveModel,
          avoidAccountIds: [...avoidAccounts],
          ...(!useUnifiedManual && l1Pick !== undefined ? { l1PickOverride: l1Pick } : {}),
        })
        if (decision.kind !== 'selected') {
          return {
            ok: false,
            text: '',
            conversationId: null,
            error: lastError || (cfg.authMode === 'gemini_api_key'
              ? 'All configured Gemini API keys are currently unavailable (cooling down, invalid, or disabled)'
              : 'All Antigravity accounts are currently unavailable (cooling down, quota exhausted, or disabled)'),
            durationMs: totalDurationMs,
          }
        }
        routeTier = decision.tier
        if (decision.tier === 'llm_gateway') {
          account = gateway ? gateway.buildAccount(cfg) : buildGatewayAccount(cfg, gwState)
        } else if (decision.tier === 'gemini_api_key') {
          geminiKeys?.markActive(decision.key.id)
          account = geminiKeys?.buildAccountForKey(decision.key, cfg.proxyUrl)
        } else {
          account = decision.account
          if (decision.tier === 'pool_credits') pool?.markCreditsAccountActive?.(decision.account.id)
        }
        const slotKey = `${routeTier}:${account?.id ?? ''}`
        if (!account || triedTierSlots.has(slotKey)) {
          return {
            ok: false,
            text: '',
            conversationId: null,
            error: lastError || 'All Antigravity accounts are currently unavailable (cooling down, quota exhausted, or disabled)',
            durationMs: totalDurationMs,
          }
        }
        triedTierSlots.add(slotKey)
      }

      const agySettings = resolveEffectiveAgySettings({
        activeModel: effectiveModel,
        cfg,
        routeTier,
        ...(rawAgySettings !== '' ? { agySettings: rawAgySettings } : {}),
        ...(account !== undefined ? { account } : {}),
      })
      const attemptArgs = [
        ...baseArgs,
        ...(agySettings !== undefined ? ['--settings', agySettings] : []),
        ...(activeEffort !== '' ? ['--effort', activeEffort] : []),
      ]
      const out = await runSingleOneShotAttempt({
        deps,
        cfg,
        bin,
        baseArgs: attemptArgs,
        prompt,
        ...(attempt === 0 && req.conversationId !== undefined ? { conversationId: req.conversationId } : {}),
        ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
        hasSchema,
        ...(activeEffort !== '' ? { effort: activeEffort } : {}),
        timeoutMs,
        ...(req.signal !== undefined ? { signal: req.signal } : {}),
        ...(pool !== undefined ? { pool } : {}),
        ...(geminiKeys !== undefined ? { geminiKeys } : {}), ...(gateway !== undefined ? { gateway } : {}),
        ...(account !== undefined ? { account } : {}),
        routeTier,
        family,
        ...(effectiveModel !== '' ? { model: effectiveModel } : {}),
        canRetry: attempt + 1 < maxAttempts,
        ...(req.onEvent !== undefined ? { onEvent: req.onEvent } : {}),
        ...(req.onAttemptStart !== undefined ? { onAttemptStart: req.onAttemptStart } : {}),
      })
      if (out.kind === 'effort-refused') {
        totalDurationMs += out.durationMs
        deps.onEffortUnsupported?.(out.refusedModel)
        if (!effortRetried) {
          effortRetried = true
          const failedEffort = activeEffort
          activeEffort = ''
          if (account) triedTierSlots.delete(`${routeTier}:${account.id}`)
          attempt--
          void failedEffort
          continue
        }
        return {
          ok: false,
          text: '',
          conversationId: null,
          ...(account ? { accountId: account.id } : {}),
          error: `effort "${activeEffort}" is not supported for model ${out.refusedModel}`,
          durationMs: totalDurationMs,
        }
      }
      if (out.kind === 'transient-retry') {
        totalDurationMs += out.durationMs
        lastError = out.error
        if (transientRetries < 2) {
          transientRetries += 1
          await sleepWithAbort(transientRetryDelayMs(transientRetries), req.signal)
          if (req.signal?.aborted) {
            return { ok: false, text: '', conversationId: null, error: 'aborted', durationMs: totalDurationMs }
          }
          if (account) triedTierSlots.delete(`${routeTier}:${account.id}`)
          attempt--
          continue
        }
        if (pooledRouting && account && attempt + 1 < maxAttempts) {
          if (routeTier === 'pool_free') pool?.advanceAccount(account.id, family, effectiveModel || undefined)
          else if (routeTier === 'pool_credits') {
            pool?.recordCreditsFailure(account.id, out.error, { advanceOnly: true, useG1CreditsGlobal: cfg.useG1Credits, family })
          }
          avoidAccounts.add(account.id)
          continue
        }
        return {
          ok: false,
          text: '',
          conversationId: null,
          ...(account ? { accountId: account.id } : {}),
          error: out.error,
          durationMs: totalDurationMs,
        }
      }
      if (out.kind === 'retry') {
        totalDurationMs += out.durationMs
        lastError = out.error
        if (account) {
          const allowL2Followup = routeTier === 'pool_free'
            && cfg.authMode === 'pool_fallback'
            && pool !== undefined
            && !pool.isAccountEligibleForModel(account, family, effectiveModel || undefined)
            && pool.isAccountCreditsEligible(account, family, cfg.useG1Credits, effectiveModel || undefined)
          if (!allowL2Followup) avoidAccounts.add(account.id)
        }
        continue
      }
      return { ...out.result, durationMs: totalDurationMs + out.result.durationMs }
    }

    return {
      ok: false,
      text: '',
      conversationId: null,
      error: lastError || 'All Antigravity accounts are currently unavailable',
      durationMs: totalDurationMs,
    }
  } finally {
    if (cleanup) void cleanup().catch(() => {})
  }
}
