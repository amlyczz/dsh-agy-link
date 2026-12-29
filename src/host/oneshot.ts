// One-shot text runner shared by the agy_ask tool: spawn agy, collect the
// final response text (streamed text steps, else the result envelope), and
// surface the conversation id so the caller can continue later.
import { parsePrintTimeoutMinutes } from '../common/config.ts'
import { modelFamilyOf, type ManagedAccount, type RouteTier } from '../common/pool-types.ts'
import { sleepWithAbort, transientRetryDelayMs, type AgyEvent, type PluginConfig } from '../common/types.ts'
import { resolveEffectiveAgySettings } from '../provider/attempt-settings.ts'
import { sameModelId } from '../provider/effort-policy.ts'
import { prepareOneShotCwdAndPrompt, schemaArgs } from './oneshot-files.ts'
import { stripNulBytes } from './runner.ts'
import {
  oneshotEnv,
  runSingleOneShotAttempt,
  selectOneShotRoute,
  shouldAcquireOneShotSlot,
  validateOneShotKeyMode,
  type OneShotDeps,
} from './oneshot-attempt.ts'
import type { OneShotResult } from './run-settlement.ts'

export { inlineFiles, resolveDirectoryChain, resolveSpawnCwd, schemaArgs } from './oneshot-files.ts'
export { oneshotEnv, shouldAcquireOneShotSlot, type OneShotDeps, type OneShotResult }

interface OneShotRequest {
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
}

function buildOneShotBaseArgs(cfg: PluginConfig, req: OneShotRequest, deps: OneShotDeps): {
  baseArgs: string[]
  timeoutMs: number
  effectiveModel: string
  activeEffort: string
  rawAgySettings: string
} {
  const timeoutMs = req.timeoutMs ?? cfg.timeoutMs
  let printTimeoutMins = req.timeoutMs !== undefined
    ? Math.max(1, Math.ceil(req.timeoutMs / 60_000))
    : parsePrintTimeoutMinutes(cfg.printTimeout, cfg.printTimeoutMs, 60)
  if (req.timeoutMs === undefined && cfg.maxTurnMinutes > 0 && printTimeoutMins > cfg.maxTurnMinutes) {
    printTimeoutMins = cfg.maxTurnMinutes
  }
  const baseArgs: string[] = ['--output-format', 'stream-json', '--print-timeout', `${printTimeoutMins}m`]
  const mode = (req.mode ?? cfg.permissionMode).trim()
  if (mode === 'skip') baseArgs.push('--dangerously-skip-permissions')
  else if (mode !== '' && mode !== 'default') baseArgs.push('--mode', mode)
  if (req.disableSlashCommands === true) baseArgs.push('--disable-slash-commands')
  if (req.sandbox ?? cfg.sandbox) baseArgs.push('--sandbox')
  const agent = (req.agent ?? cfg.agent).trim()
  if (agent !== '') baseArgs.push('--agent', agent)
  const effectiveModel = (req.model ?? cfg.defaultModel ?? '').trim()
  if (effectiveModel !== '') baseArgs.push('--model', effectiveModel)
  let activeEffort = (req.effort ?? '').trim()
  if (activeEffort !== '' && effectiveModel !== '') {
    const learned = deps.effortUnsupported?.() ?? []
    if (learned.some((m) => m !== '' && sameModelId(m, effectiveModel))) activeEffort = ''
  }
  return { baseArgs, timeoutMs, effectiveModel, activeEffort, rawAgySettings: (req.agySettings ?? cfg.agySettings).trim() }
}

export async function runAgyOnce(deps: OneShotDeps, req: OneShotRequest): Promise<OneShotResult> {
  const cfg = deps.cfg()
  const bin = deps.bin()
  if (!bin) return { ok: false, text: '', conversationId: null, error: 'agy binary not found', durationMs: 0 }
  const { baseArgs, timeoutMs, effectiveModel, activeEffort: initialEffort, rawAgySettings } = buildOneShotBaseArgs(cfg, req, deps)
  const prepared = await prepareOneShotCwdAndPrompt(req.prompt, req.cwd, cfg.workspaceRoot, req.readPaths)
  if (!prepared.ok) return { ok: false, text: '', conversationId: null, error: prepared.error, durationMs: 0 }
  const prompt = stripNulBytes(prepared.prompt)
  const pool = deps.pool?.()
  const geminiKeys = deps.geminiKeys?.()
  const hasEnabledKeys = geminiKeys ? geminiKeys.hasEnabledKey() : false
  const keyErr = validateOneShotKeyMode(cfg, effectiveModel, hasEnabledKeys)
  if (keyErr !== null) return { ok: false, text: '', conversationId: null, error: keyErr, durationMs: 0 }

  const family = modelFamilyOf(effectiveModel || 'gemini')
  const hasOAuthAccounts = pool ? pool.getAccounts().length > 0 : false
  const pooledRouting = cfg.authMode === 'gemini_api_key' || hasOAuthAccounts || (cfg.authMode === 'pool_fallback' && hasEnabledKeys)
  const oauthEnabledCount = pool ? pool.getAccounts().filter((a) => a.enabled).length : 0
  const keyEnabledCount = geminiKeys ? geminiKeys.getPool().keys.filter((k) => k.enabled).length : 0
  const maxAttempts = pooledRouting ? Math.min(Math.max(1, oauthEnabledCount * 2 + keyEnabledCount), 24) : 1
  const avoidAccounts = new Set<string>()
  const triedTierSlots = new Set<string>()
  let totalDurationMs = 0, lastError = '', activeEffort = initialEffort, effortRetried = false, transientRetries = 0
  const hasSchema = req.schema !== undefined && req.schema !== null
  let cleanup: (() => Promise<void>) | null = null
  try {
    if (hasSchema) {
      const sa = await schemaArgs(req.schema)
      baseArgs.push(...sa.args)
      cleanup = sa.cleanup
    }
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (req.signal?.aborted) return { ok: false, text: '', conversationId: null, error: 'aborted', durationMs: totalDurationMs }
      let account: ManagedAccount | undefined
      let routeTier: RouteTier = 'pool_free'
      if (pooledRouting) {
        const route = selectOneShotRoute({ cfg, pool, geminiKeys, family, effectiveModel, avoidAccounts, triedTierSlots, lastError, totalDurationMs })
        if (!route.ok) return route.result
        account = route.value.account
        routeTier = route.value.routeTier
      }
      const agySettings = resolveEffectiveAgySettings({
        activeModel: effectiveModel, cfg, routeTier,
        ...(rawAgySettings !== '' ? { agySettings: rawAgySettings } : {}),
        ...(account !== undefined ? { account } : {}),
      })
      const attemptArgs = [...baseArgs, ...(agySettings !== undefined ? ['--settings', agySettings] : []), ...(activeEffort !== '' ? ['--effort', activeEffort] : [])]
      const out = await runSingleOneShotAttempt({
        deps, cfg, bin, baseArgs: attemptArgs, prompt,
        ...(attempt === 0 && req.conversationId !== undefined ? { conversationId: req.conversationId } : {}),
        ...(prepared.cwd !== undefined ? { cwd: prepared.cwd } : {}), hasSchema,
        ...(activeEffort !== '' ? { effort: activeEffort } : {}), timeoutMs,
        ...(req.signal !== undefined ? { signal: req.signal } : {}),
        ...(pool !== undefined ? { pool } : {}), ...(geminiKeys !== undefined ? { geminiKeys } : {}),
        ...(account !== undefined ? { account } : {}), routeTier, family,
        ...(effectiveModel !== '' ? { model: effectiveModel } : {}), canRetry: attempt + 1 < maxAttempts,
        ...(req.onEvent !== undefined ? { onEvent: req.onEvent } : {}),
        ...(req.onAttemptStart !== undefined ? { onAttemptStart: req.onAttemptStart } : {}),
      })
      if (out.kind === 'effort-refused') {
        totalDurationMs += out.durationMs
        deps.onEffortUnsupported?.(out.refusedModel)
        if (!effortRetried) {
          effortRetried = true; activeEffort = ''
          if (account) triedTierSlots.delete(`${routeTier}:${account.id}`)
          attempt--; continue
        }
        return { ok: false, text: '', conversationId: null, ...(account ? { accountId: account.id } : {}), error: `effort "${activeEffort}" is not supported for model ${out.refusedModel}`, durationMs: totalDurationMs }
      }
      if (out.kind === 'transient-retry') {
        totalDurationMs += out.durationMs; lastError = out.error
        if (transientRetries < 2) {
          transientRetries += 1
          await sleepWithAbort(transientRetryDelayMs(transientRetries), req.signal)
          if (req.signal?.aborted) return { ok: false, text: '', conversationId: null, error: 'aborted', durationMs: totalDurationMs }
          if (account) triedTierSlots.delete(`${routeTier}:${account.id}`)
          attempt--; continue
        }
        if (pooledRouting && account && attempt + 1 < maxAttempts) {
          if (routeTier === 'pool_free') pool?.advanceAccount(account.id, family, effectiveModel || undefined)
          else if (routeTier === 'pool_credits') pool?.recordCreditsFailure(account.id, out.error, { advanceOnly: true, useG1CreditsGlobal: cfg.useG1Credits, family })
          avoidAccounts.add(account.id); continue
        }
        return { ok: false, text: '', conversationId: null, ...(account ? { accountId: account.id } : {}), error: out.error, durationMs: totalDurationMs }
      }
      if (out.kind === 'retry') {
        totalDurationMs += out.durationMs; lastError = out.error
        if (account) {
          const allowL2Followup = routeTier === 'pool_free' && cfg.authMode === 'pool_fallback' && pool !== undefined
            && !pool.isAccountEligibleForModel(account, family, effectiveModel || undefined)
            && pool.isAccountCreditsEligible(account, family, cfg.useG1Credits, effectiveModel || undefined)
          if (!allowL2Followup) avoidAccounts.add(account.id)
        }
        continue
      }
      return { ...out.result, durationMs: totalDurationMs + out.result.durationMs }
    }
    return { ok: false, text: '', conversationId: null, error: lastError || 'All Antigravity accounts are currently unavailable', durationMs: totalDurationMs }
  } finally {
    if (cleanup) void cleanup().catch(() => undefined)
  }
}
