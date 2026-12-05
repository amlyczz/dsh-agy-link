// One-shot text runner shared by the agy_ask tool: spawn agy, collect the
// final response text (streamed text steps, else the result envelope), and
// surface the conversation id so the caller can continue later.
import { sleepWithAbort, transientRetryDelayMs, type PluginConfig } from '../common/types.ts'
import { modelFamilyOf, type ManagedAccount, type ModelFamily } from '../common/pool-types.ts'
import type { AccountPoolManager } from './pool.ts'
import {
  AbortedWaitError,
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
import { settleRunFailure, settleSlotUnavailable } from './run-settlement.ts'
import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { buildOrchestratorSettingsObject, isOrchestratorModel, mergeOrchestratorIntoAgySettings } from '../common/orchestrator.ts'
import { resolveModelSlug } from './models.ts'
import { parsePrintTimeoutMinutes } from '../common/config.ts'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { AgyEvent } from '../common/types.ts'

/** Per-file inline cap; larger files are truncated. */
const INLINE_MAX_BYTES = 256 * 1024

const SENSITIVE_INLINE_RE = /(?:^|[/\\])(?:\.env(?:\.[^/\\]+)?|antigravity-oauth-token|\.primary-credential\.json|id_rsa|id_ed25519)(?:$|[/\\])/i

/** Truncate a buffer to <= max bytes without splitting a UTF-8 code point. */
function truncateUtf8(buf: Buffer, max: number): Buffer {
  if (buf.length <= max) return buf
  let end = max
  let i = end - 1
  let back = 0
  while (i >= 0 && (buf[i]! & 0xc0) === 0x80 && back < 3) {
    i--
    back++
  }
  if (i >= 0) {
    const lead = buf[i]!
    const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1
    if (i + need > end) end = i
  }
  return buf.subarray(0, end)
}

/** Text-detection: anything that is very likely not binary. */
function looksTextual(head: string): boolean {
  if (head === '') return true
  let suspicious = 0
  const n = Math.min(head.length, 2000)
  for (let i = 0; i < n; i++) {
    const c = head.charCodeAt(i)
    if (c === 0 || (c < 9 && c !== 0) || (c > 13 && c < 32)) suspicious++
  }
  return suspicious / n < 0.05
}

/**
 * Inline text files into the prompt (v0.2): each readable textual file inside
 * `cwd` becomes a fenced section. Paths escaping `cwd` (via `..`, symlinks, or
 * outside absolute paths) or naming sensitive credential files are refused.
 */
export async function inlineFiles(
  prompt: string,
  paths: readonly string[],
  cwd: string,
): Promise<string> {
  if (paths.length === 0) return prompt
  const rootReal = await realpath(resolve(cwd)).catch(() => resolve(cwd))
  const sections: string[] = []
  for (const raw of paths) {
    const candidate = isAbsolute(raw) ? resolve(raw) : resolve(cwd, raw)
    let note = ''
    let body = ''
    try {
      const targetReal = await realpath(candidate)
      const rel = relative(rootReal, targetReal)
      if (rel.startsWith('..') || isAbsolute(rel) || SENSITIVE_INLINE_RE.test(targetReal)) {
        note = '(skipped: outside workspace boundary - ' + raw + ')'
      } else {
        const buf = await readFile(targetReal)
        if (!looksTextual(buf.subarray(0, Math.min(buf.length, 4096)).toString('utf8'))) {
          note = '(skipped: binary file - reference it by path and let agy read it with its own tools)'
        } else if (buf.byteLength > INLINE_MAX_BYTES) {
          note = '(truncated to the first ' + INLINE_MAX_BYTES + ' bytes)'
          body = truncateUtf8(buf, INLINE_MAX_BYTES).toString('utf8')
        } else {
          body = buf.toString('utf8')
        }
      }
    } catch {
      note = '(skipped: unreadable - ' + raw + ')'
    }
    sections.push('--- file: ' + candidate + ' ' + note + ' ---' + '\n' + body)
  }
  return prompt + '\n\n' + sections.join('\n\n')
}

/** Write a JSON schema to a temp file; returns the --json-schema argv tail. */
export async function schemaArgs(schema: unknown): Promise<{ args: string[]; cleanup: () => Promise<void> }> {
  const text = JSON.stringify(schema)
  const dir = await mkdtemp(join(tmpdir(), 'agy-schema-'))
  const file = join(dir, 'schema.json')
  await writeFile(file, text, 'utf8')
  return { args: ['--json-schema', file], cleanup: () => rm(dir, { recursive: true, force: true }) }
}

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

export interface OneShotResult {
  ok: boolean
  text: string
  conversationId: string | null
  accountId?: string
  error?: string
  durationMs: number
}

export interface OneShotDeps {
  cfg: () => PluginConfig
  bin: () => string | null
  pool?: () => AccountPoolManager | undefined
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
  if (opts.account.dir && !opts.account.systemHome && supportsSshIsolation(opts.agyVersion)) {
    return false
  }
  return true
}

type SingleOneShotAttemptOutcome =
  | { kind: 'done'; result: OneShotResult }
  | { kind: 'retry'; error: string; durationMs: number }
  | { kind: 'transient-retry'; error: string; durationMs: number }
  | { kind: 'effort-refused'; refusedModel: string; durationMs: number }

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
  account?: ManagedAccount
  family: ModelFamily
  model?: string
  canRetry: boolean
  onEvent?: (ev: AgyEvent) => void
  onAttemptStart?: () => void
}): Promise<SingleOneShotAttemptOutcome> {
  const { deps, cfg, bin, baseArgs, prompt, conversationId: reqCid, cwd, hasSchema, effort, timeoutMs, signal, pool, account, family, model, canRetry, onEvent, onAttemptStart } = opts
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
      if (e instanceof SlotUnavailableError) {
        if (pool && account) {
          settleSlotUnavailable(pool, account, family, model, e)
          if (canRetry && pool.selectAccount(family, model) !== null) {
            return { kind: 'retry', error: e.message, durationMs: 0 }
          }
        }
        return { kind: 'done', result: { ok: false, text: '', conversationId: null, ...accountTag, error: e.message, durationMs: 0 } }
      }
      const msg = e instanceof Error ? e.message : String(e)
      return { kind: 'done', result: { ok: false, text: '', conversationId: null, ...accountTag, error: msg, durationMs: 0 } }
    }

    if (account && account.dir) ensureIsolatedKeychain(account.dir)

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
    const effectiveCwd = cwd && cwd.trim() !== '' ? cwd.trim() : (cfg.workspaceRoot !== '' ? cfg.workspaceRoot : undefined)
    onAttemptStart?.()
    const proc = startAgyProcess({
      bin,
      args,
      cwd: effectiveCwd,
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

    const failure = settleRunFailure(pool, account, family, model, {
      rawErr,
      resultText,
      resultOk,
      ...(resultError !== undefined ? { resultError } : {}),
      text,
      sawAuthFailure: parser.stats.sawAuthFailure,
      effortRefusedModel: effort ? parseEffortUnsupported(rawErr) : null,
    })
    if (failure !== null) {
      if (failure.kind === 'effort') {
        return { kind: 'effort-refused', refusedModel: failure.refusedModel, durationMs: outcome.durationMs }
      }
      if (failure.kind === 'transient') {
        return { kind: 'transient-retry', error: failure.error, durationMs: outcome.durationMs }
      }
      // TOS is terminal and a non-consumable policy failure would fail on any account.
      const retryable = failure.kind !== 'tos' && failure.kind !== 'non_consumable'
      if (retryable && canRetry && pool && pool.selectAccount(family, model) !== null) {
        return { kind: 'retry', error: failure.error, durationMs: outcome.durationMs }
      }
      return { kind: 'done', result: { ok: false, text: '', conversationId, ...accountTag, error: failure.error, durationMs: outcome.durationMs } }
    }

    if (outcome.code !== 0 && text === '') {
      const envelopeError = parser.stats.lastResultError ?? ''
      const detail = envelopeError !== ''
        ? envelopeError
        : (outcome.stderrTail.trim() !== '' ? outcome.stderrTail.trim().slice(-300) : toolErrors.join('; '))
      return { kind: 'done', result: { ok: false, text: '', conversationId, ...accountTag, error: 'agy exited with code ' + outcome.code + (detail ? ': ' + detail : ''), durationMs: outcome.durationMs } }
    }
    if (text !== '') {
      if (pool && account) pool.recordSuccess(account.id, family)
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
  const resolvedModel = effectiveModel !== '' ? resolveModelSlug(effectiveModel) : ''
  const orchestrator = isOrchestratorModel(resolvedModel)
    ? buildOrchestratorSettingsObject(cfg)
    : undefined
  const rawAgySettings = (req.agySettings ?? cfg.agySettings).trim()
  const agySettings = mergeOrchestratorIntoAgySettings(
    rawAgySettings === '' ? undefined : rawAgySettings,
    orchestrator,
    (filePath) => readFileSync(filePath, 'utf8'),
  )
  if (agySettings !== undefined) baseArgs.push('--settings', agySettings)
  if (effectiveModel !== '') baseArgs.push('--model', effectiveModel)

  let activeEffort = (req.effort ?? '').trim()
  if (activeEffort !== '' && effectiveModel !== '') {
    const learned = deps.effortUnsupported?.() ?? []
    if (learned.some((m) => m !== '' && sameModelId(m, effectiveModel))) activeEffort = ''
  }

  let prompt = req.prompt
  if (req.readPaths && req.readPaths.length > 0) {
    const workDir = req.cwd && req.cwd.trim() !== '' ? req.cwd.trim() : (cfg.workspaceRoot !== '' ? cfg.workspaceRoot : process.cwd())
    prompt = await inlineFiles(prompt, req.readPaths, workDir)
  }
  prompt = stripNulBytes(prompt)

  const pool = deps.pool?.()
  const family = modelFamilyOf(effectiveModel || 'gemini')
  const enabledCount = pool ? pool.getAccounts().filter((a) => a.enabled).length : 0
  const maxAttempts = pool ? Math.min(Math.max(1, enabledCount), 17) : 1
  const triedAccounts = new Set<string>()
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
      if (pool && pool.getAccounts().length > 0) {
        const selected = pool.selectAccount(family, effectiveModel || undefined)
        if (!selected || triedAccounts.has(selected.id)) {
          return {
            ok: false,
            text: '',
            conversationId: null,
            error: lastError || 'All Antigravity accounts are currently unavailable (cooling down, quota exhausted, or disabled)',
            durationMs: totalDurationMs,
          }
        }
        account = selected
        triedAccounts.add(selected.id)
      }

      const attemptArgs = activeEffort !== '' ? [...baseArgs, '--effort', activeEffort] : baseArgs
      const out = await runSingleOneShotAttempt({
        deps,
        cfg,
        bin,
        baseArgs: attemptArgs,
        prompt,
        ...(attempt === 0 && req.conversationId !== undefined ? { conversationId: req.conversationId } : {}),
        ...(req.cwd !== undefined ? { cwd: req.cwd } : {}),
        hasSchema,
        ...(activeEffort !== '' ? { effort: activeEffort } : {}),
        timeoutMs,
        ...(req.signal !== undefined ? { signal: req.signal } : {}),
        ...(pool !== undefined ? { pool } : {}),
        ...(account !== undefined ? { account } : {}),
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
          if (account) triedAccounts.delete(account.id)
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
          if (account) triedAccounts.delete(account.id)
          attempt--
          continue
        }
        if (pool && account && attempt + 1 < maxAttempts) {
          pool.advanceAccount(account.id, family, effectiveModel || undefined)
          const next = pool.selectAccount(family, effectiveModel || undefined)
          if (next && !triedAccounts.has(next.id)) continue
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
