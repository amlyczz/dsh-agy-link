// Persistent `agy acp` stdio JSON-RPC client process.
import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import type { AccountPlanTier } from '../../common/pool-types.ts'
import { parseAcpPlanTier } from '../../common/plan-tier.ts'
import { raceAbort, type PermissionMode } from '../../common/types.ts'
import { preemptAgyAutoUpdate } from '../../runtime/agy/auto-updater.ts'
import { killTree } from '../../runtime/agy/process.ts'
import { consoleOutputEncoding, makeLineDecoder } from '../../runtime/agy/console.ts'
import { applySystemProxyFallback, withAgyQuietEnv } from '../../runtime/agy/env.ts'
import { detectSystemProxy } from '../../runtime/net/system-proxy.ts'
import { assertProcessIdentity, awaitAuthEvidence, readAuthEmailFromLog, type AuthEvidence } from './identity.ts'
import {
  describePermissionRequest,
  extractAvailableCommands,
  pickPermissionOption,
  resolvePermissionOutcome,
  type AcpPermissionOutcome,
  type AvailableCommand,
  type JsonRpcResponse,
} from './protocol.ts'
import { runAcpTurn, type AcpPromptOptions } from './turn.ts'
import { collectAdvertisedModels, extractCurrentModelId, prefillSessionConfigFromCurrentModel, type AcpAdvertisedModel } from './session-models.ts'
import {
  AcpRpcError, applyAcpSessionConfig, applyForkedSessionConfig, forkAcpSession,
  sessionFingerprint, type OpenOptions, restoreAcpSession,
  type AcpOpenSessionResult,
  type AcpProcessOptions,
  type AcpSessionConfigState,
  type AcpSessionOpenStatus,
  type AcpSessionOpsHost,
  type AcpStdioMcpServer,
} from './session-ops.ts'
export { AcpRpcError } from './session-ops.ts'
export type { AcpOpenSessionResult, AcpProcessOptions, AcpSessionOpenStatus } from './session-ops.ts'
import { buildAcpSpawnArgs, resolveAcpLogFile, spawnAcpChild } from './spawn.ts'
import { AcpSessionHandoffError, ClosingSessionGuard, confirmSessionClose, DEFAULT_HANDOFF_EXIT_MS, SessionClaimLock, waitExitOnEmitter, waitPromptSettledOnEmitter } from './session-handoff.ts'

/** Absolute stderr kept per process; older bytes are dropped from the front. */
const STDERR_MAX_CHARS = 256 * 1024
/** Hard cap on a single unterminated stdout JSON-RPC line to avoid unbounded growth. */
const STDOUT_LINE_MAX_CHARS = 32 * 1024 * 1024

interface PendingRpc {
  resolve: (res: Record<string, unknown>) => void
  reject: (err: Error) => void
  timer?: NodeJS.Timeout
  cleanup?: () => void
  /** RPC name: lets `isBusy` tell a long turn from a short control request. */
  method: string
  sessionId?: string
}

export class AcpProcess extends EventEmitter {
  private child: ChildProcess | null = null
  private nextId = 1
  private readonly pending = new Map<number, PendingRpc>()
  private readonly sessionListeners = new Map<string, Set<(u: Record<string, unknown>) => void>>()
  private readonly permissionHandlers = new Map<string, (params: Record<string, unknown>) => Promise<AcpPermissionOutcome | null>>()
  private readonly permissionDeniers = new Map<string, (toolName: string) => boolean>()
  private readonly openSessions = new Set<string>()
  private readonly closing = new ClosingSessionGuard()
  private readonly closeRequests = new Map<string, Promise<boolean>>()
  private readonly openClaim = new SessionClaimLock()
  // Last applied mode/model/effort per session (`set_config_option` is not idempotent, #167).
  private readonly sessionConfigs = new Map<string, AcpSessionConfigState>()
  private readonly sessionMcpFingerprints = new Map<string, string>() // MCP fingerprint per open session (#378)
  /** Advertised model ids per session (atomic `${model}-${effort}` switch). */
  private readonly sessionModels = new Map<string, Set<string>>()
  private readonly modelLabels = new Map<string, string>()
  private readonly sessionCurrentModels = new Map<string, string>()
  readonly processRoute: string | undefined
  private buffer = ''
  private droppingOversizedLine = false
  /** Per-turn stderr window with absolute offsets so old warnings never poison later failures. */
  private stderrBuffer = ''
  private stderrStart = 0
  private stderrEnd = 0
  private logFile: string | null = null
  /** Identity agy reported for THIS process (cached: the log line never changes). */
  private authEmail: string | null = null
  private identityProbe: Promise<AuthEvidence> | null = null
  private alive = false
  /** True before spawn and once the child's OS `close` event has actually fired. */
  private exited = true
  private supportsInlineImages = false
  private supportsSysPromptAppend = false
  private supportsSessionFork = false
  private activePrompts = 0
  private readonly rebuiltSessions = new Set<string>()
  private availableCommands: AvailableCommand[] = []
  private observedTier: AccountPlanTier | undefined
  private initPromise: Promise<Record<string, unknown>> | null = null
  lastUsedAt = Date.now()

  constructor(private readonly opts: AcpProcessOptions) {
    super()
    this.processRoute = opts.env?.DSH_MCP_ROUTE
  }

  isAlive(): boolean { return this.alive && this.child !== null }
  hasExited(): boolean { return this.exited }
  waitForExit(timeoutMs = DEFAULT_HANDOFF_EXIT_MS, signal?: AbortSignal): Promise<boolean> {
    return waitExitOnEmitter(this, () => this.exited, timeoutMs, signal)
  }
  get canForkSession(): boolean { return this.supportsSessionFork }
  get advertisedCommands(): readonly AvailableCommand[] { return this.availableCommands }
  get observedPlanTier(): AccountPlanTier | undefined { return this.observedTier }
  /** Foreground prompts own the process until completion, timeout or cancellation. */
  hasActivePrompt(): boolean { return this.activePrompts > 0 }
  /** Live child pid, or null before start / after exit (stray reconciliation). */
  get pid(): number | null { return this.child?.pid ?? null }
  /** A `session/prompt` is still in flight — the child is mid-turn, however quiet (#182). */
  get isBusy(): boolean {
    for (const p of this.pending.values()) if (p.method === 'session/prompt') return true
    return false
  }
  /** True when `sessionId` still has an unresolved `session/prompt` RPC on this process. */
  hasPendingPromptFor(sessionId: string): boolean {
    for (const p of this.pending.values()) {
      if (p.method === 'session/prompt' && p.sessionId === sessionId) return true
    }
    return false
  }
  get residentIds(): readonly string[] { return [...this.openSessions] }
  get sessionCount(): number { return this.openSessions.size }
  /** Tail of the process stderr (diagnostics / crash messages). */
  get stderr(): string { return this.stderrBuffer.slice(-4096) }
  /** Absolute stderr offset right now; pass it to `readStderrSince` later. */
  stderrOffset(): number { return this.stderrEnd }
  /** stderr text produced since `offset` ('' when the window already rotated past it). */
  readStderrSince(offset: number): string {
    const from = Math.max(offset, this.stderrStart)
    if (from >= this.stderrEnd) return ''
    return this.stderrBuffer.slice(from - this.stderrStart)
  }
  /** Path of the agy ACP log this process writes (null until started). */
  get logFilePath(): string | null { return this.logFile }
  /** True when the remote `agy acp` advertised `promptCapabilities.image === true`. */
  get supportsImageBlocks(): boolean { return this.supportsInlineImages }
  /** True when `agy acp` advertised `_meta.antigravity.systemPrompt.append === true`. */
  get supportsSystemPromptAppend(): boolean { return this.supportsSysPromptAppend }
  /** Union of live model ids advertised by this ACP server across sessions. */
  get advertisedModelIds(): string[] {
    const out = new Set<string>()
    for (const ids of this.sessionModels.values()) for (const id of ids) out.add(id)
    return [...out]
  }
  get advertisedModels(): AcpAdvertisedModel[] {
    return this.advertisedModelIds.map((slug) => ({ slug, label: this.modelLabels.get(slug) ?? slug }))
  }
  hasOpenSession(sessionId: string): boolean { return this.openSessions.has(sessionId) }
  consumeRebuiltSession(sessionId: string): boolean { return this.rebuiltSessions.delete(sessionId) }

  /** The account agy authenticated as, read from its `--log-file` (Gate 2 identity check). */
  readAuthEmail(): string | null {
    if (this.authEmail !== null) return this.authEmail
    const email = readAuthEmailFromLog(this.logFile)
    if (email !== null) this.authEmail = email
    return email
  }

  private appendStderr(text: string): void {
    if (text === '') return
    this.stderrBuffer += text
    this.stderrEnd += text.length
    if (this.stderrBuffer.length > STDERR_MAX_CHARS) {
      const drop = this.stderrBuffer.length - STDERR_MAX_CHARS
      this.stderrBuffer = this.stderrBuffer.slice(drop)
      this.stderrStart += drop
    }
  }

  /** Reserve per-process `--log-file` path owned by the plugin for empty-turn diagnostics. */
  private resolveLogFile(): string {
    return (this.logFile ??= resolveAcpLogFile(this.opts.logFile, this.opts.logDir))
  }

  subscribeSession(sessionId: string, listener: (u: Record<string, unknown>) => void): () => void {
    let set = this.sessionListeners.get(sessionId)
    if (!set) { set = new Set(); this.sessionListeners.set(sessionId, set) }
    set.add(listener)
    return () => {
      const current = this.sessionListeners.get(sessionId)
      if (!current) return
      current.delete(listener)
      if (current.size === 0) this.sessionListeners.delete(sessionId)
    }
  }

  private ensureStarted(): void {
    if (this.child !== null) return
    const env = withAgyQuietEnv(this.opts.env ?? process.env)
    // GUI hosts often lack shell proxy vars (#409): fall back only when none set.
    applySystemProxyFallback(env, detectSystemProxy, (msg) => this.opts.log?.(`[acp] ${msg}`))
    if (this.opts.preemptAutoUpdate !== false) preemptAgyAutoUpdate(env)
    const args = buildAcpSpawnArgs(this.opts, this.resolveLogFile())

    const child = spawnAcpChild(this.opts, args, env)
    this.child = child
    this.alive = true
    this.exited = false
    child.stdin?.on('error', () => {})
    let exitEmitted = false
    const emitExit = (code: number | null, sig: NodeJS.Signals | null): void => {
      if (exitEmitted) return
      exitEmitted = true
      this.emit('exit', code, sig)
    }

    const outDec = makeLineDecoder(consoleOutputEncoding())
    const errDec = makeLineDecoder(consoleOutputEncoding())
    child.stdout?.on('data', (chunk: Buffer) => this.consumeStdout(outDec.push(chunk)))
    child.stderr?.on('data', (chunk: Buffer) => this.appendStderr(errDec.push(chunk)))
    child.on('close', (code, sig) => {
      this.consumeStdout(outDec.flush() + '\n')
      this.appendStderr(errDec.flush())
      this.alive = false
      this.exited = true
      this.child = null
      const tail = this.stderr.slice(-240).trim()
      const err = new Error(`agy acp exited (code=${String(code)}, signal=${String(sig)})${tail !== '' ? `: ${tail}` : ''}`)
      for (const [, p] of this.pending) {
        if (p.timer) clearTimeout(p.timer)
        p.cleanup?.()
        p.reject(err)
      }
      this.pending.clear(); this.openSessions.clear(); this.closing.clearAll()
      this.sessionConfigs.clear(); this.sessionModels.clear(); this.modelLabels.clear(); this.sessionCurrentModels.clear(); this.sessionMcpFingerprints.clear()
      this.emit('rpc-settled', '')
      emitExit(code, sig)
    })
    child.on('error', (err) => {
      this.alive = false
      if (child.pid === undefined) { this.exited = true; emitExit(null, null) }
      this.appendStderr(String(err))
    })
  }

  private consumeStdout(text: string): void {
    if (text === '') return
    let rest = text
    if (this.droppingOversizedLine) {
      const nl = rest.indexOf('\n')
      if (nl < 0) return
      this.droppingOversizedLine = false
      rest = rest.slice(nl + 1)
      if (rest === '') return
    }
    this.buffer += rest
    let nl: number
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl).replace(/\r$/, '').trim()
      this.buffer = this.buffer.slice(nl + 1)
      if (line !== '') this.handleLine(line)
    }
    if (this.buffer.length > STDOUT_LINE_MAX_CHARS) {
      this.opts.log?.(`[acp] stdout line exceeded ${STDOUT_LINE_MAX_CHARS} chars without newline — discarding oversized frame`)
      this.buffer = ''
      this.droppingOversizedLine = true
    }
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }
    // ANY inbound frame is activity so streaming mirrored-tool runs do not look idle.
    this.lastUsedAt = Date.now()
    if ((typeof msg.id === 'number' || typeof msg.id === 'string') && typeof msg.method === 'string') {
      this.handleServerRequest(msg.id, msg.method, (msg.params ?? {}) as Record<string, unknown>)
      return
    }
    if (typeof msg.id === 'number') {
      const p = this.pending.get(msg.id)
      if (!p) return
      this.pending.delete(msg.id)
      if (p.timer) clearTimeout(p.timer)
      p.cleanup?.()
      if (p.method === 'session/prompt' && p.sessionId) this.emit('rpc-settled', p.sessionId)
      const resp = msg as unknown as JsonRpcResponse
      if (resp.error) {
        p.reject(new AcpRpcError(resp.error.message || `ACP error ${resp.error.code}`, resp.error.code))
      } else {
        p.resolve(resp.result ?? {})
      }
      return
    }
    if (msg.method === 'session/update' && msg.params && typeof msg.params === 'object') {
      const params = msg.params as { sessionId?: unknown; update?: unknown }
      const sid = typeof params.sessionId === 'string' ? params.sessionId : ''
      const update = params.update && typeof params.update === 'object' ? (params.update as Record<string, unknown>) : null
      if (sid && update) {
        const cmds = extractAvailableCommands(update)
        if (cmds !== null) this.availableCommands = cmds
        const set = this.sessionListeners.get(sid)
        if (set) for (const cb of [...set]) cb(update)
      }
    }
  }

  /** Register an async per-session handler for `session/request_permission` (bridges DSH ApprovalService). */
  setPermissionHandler(sessionId: string, handler: (params: Record<string, unknown>) => Promise<AcpPermissionOutcome | null>): () => void {
    this.permissionHandlers.set(sessionId, handler)
    return () => { if (this.permissionHandlers.get(sessionId) === handler) this.permissionHandlers.delete(sessionId) }
  }

  /** Register a synchronous per-session tool-denial predicate evaluated across all permission modes. */
  setPermissionDenier(sessionId: string, deny: (toolName: string) => boolean): () => void {
    this.permissionDeniers.set(sessionId, deny)
    return () => { if (this.permissionDeniers.get(sessionId) === deny) this.permissionDeniers.delete(sessionId) }
  }

  private handleServerRequest(id: number | string, method: string, params: Record<string, unknown>): void {
    if (method === 'session/request_permission') {
      const sid = typeof params.sessionId === 'string' ? params.sessionId : ''
      if (this.closing.isClosing(sid)) {
        this.writeLine({ jsonrpc: '2.0', id, result: { outcome: { outcome: 'cancelled' } } })
        return
      }
      if (sid !== '' && this.permissionDeniers.get(sid)?.(describePermissionRequest(params).toolName)) {
        this.writeLine({ jsonrpc: '2.0', id, result: { outcome: resolvePermissionOutcome(params, 'deny') } })
        return
      }
      const handler = sid !== '' ? this.permissionHandlers.get(sid) : undefined
      if (handler && this.opts.permissionMode !== 'skip' && this.opts.permissionMode !== 'plan') {
        this.closing.dispatchApproval(
          sid,
          () => handler(params),
          () => pickPermissionOption(params, this.opts.permissionMode),
          { outcome: 'cancelled' },
          (outcome) => { if (this.alive) this.writeLine({ jsonrpc: '2.0', id, result: { outcome } }) },
        )
        return
      }
      const outcome = pickPermissionOption(params, this.opts.permissionMode)
      this.writeLine({ jsonrpc: '2.0', id, result: { outcome } })
      return
    }
    this.writeLine({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported client method: ${method}` } })
  }

  cancelSession(sessionId: string): void {
    this.notify('session/cancel', { sessionId })
  }

  private writeLine(payload: unknown): void {
    if (!this.child?.stdin || !this.alive) throw new Error('agy acp process is not running')
    this.child.stdin.write(JSON.stringify(payload) + '\n')
  }

  request(method: string, params: Record<string, unknown>, timeoutMs = 60_000, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (signal?.aborted) return Promise.reject(new Error(`ACP request ${method} aborted`))
    this.ensureStarted()
    this.lastUsedAt = Date.now()
    const id = this.nextId++
    const sessionId = typeof params.sessionId === 'string' && params.sessionId !== '' ? params.sessionId : undefined
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined
      const onAbort = () => {
        if (!this.pending.delete(id)) return
        if (timer) clearTimeout(timer)
        if (method === 'session/prompt' && sessionId) this.emit('rpc-settled', sessionId)
        reject(new Error(`ACP request ${method} aborted`))
      }
      const cleanup = () => { signal?.removeEventListener('abort', onAbort) }
      signal?.addEventListener('abort', onAbort, { once: true })
      timer = timeoutMs > 0
        ? setTimeout(() => {
            if (!this.pending.delete(id)) return
            cleanup()
            if (method === 'session/prompt' && sessionId) this.emit('rpc-settled', sessionId)
            reject(new Error(`ACP request ${method} timed out after ${timeoutMs}ms`))
          }, timeoutMs)
        : undefined
      timer?.unref?.()
      this.pending.set(id, { resolve, reject, method, cleanup, ...(timer ? { timer } : {}), ...(sessionId ? { sessionId } : {}) })
      try {
        this.writeLine({ jsonrpc: '2.0', id, method, params })
      } catch (e) {
        this.pending.delete(id)
        if (timer) clearTimeout(timer)
        cleanup()
        reject(e instanceof Error ? e : new Error(String(e)))
      }
    })
  }

  notify(method: string, params: Record<string, unknown>): void {
    if (!this.alive || !this.child) return
    this.lastUsedAt = Date.now()
    try {
      this.writeLine({ jsonrpc: '2.0', method, params })
    } catch {
      // ignore closed pipe
    }
  }

  async ensureInitialized(signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (signal?.aborted) throw new Error('ACP initialize aborted')
    if (!this.initPromise) {
      this.initPromise = this.request('initialize', { protocolVersion: 1, clientCapabilities: {} }, 25_000)
        .then((res) => {
          const caps = (res.agentCapabilities ?? res.capabilities) as
            | {
                promptCapabilities?: { image?: unknown }
                sessionCapabilities?: { fork?: unknown }
                _meta?: { antigravity?: { systemPrompt?: { append?: unknown } } }
              }
            | undefined
          this.supportsInlineImages = caps?.promptCapabilities?.image === true
          this.supportsSessionFork = caps?.sessionCapabilities?.fork !== undefined && caps?.sessionCapabilities?.fork !== null
          this.supportsSysPromptAppend = caps?._meta?.antigravity?.systemPrompt?.append === true
          return res
        })
        .catch((err) => {
          this.initPromise = null
          throw err
        })
    }
    return raceAbort(this.initPromise, signal, 'ACP initialize aborted')
  }

  private sessionOpsHost(): AcpSessionOpsHost {
    return {
      request: (method, params, timeoutMs, signal) => this.request(method, params, timeoutMs, signal),
      subscribeSession: (sid, listener) => this.subscribeSession(sid, listener),
      rememberModels: (sid, r) => this.rememberModels(sid, r),
      closeSession: (sid) => this.closeSession(sid),
      sessionModelsFor: (sid) => this.sessionModels.get(sid),
    }
  }

  async openSession(opts: OpenOptions): Promise<AcpOpenSessionResult> {
    if (opts.resumeId) {
      return this.openClaim.run(opts.resumeId, opts.signal, () => this.openSessionInner(opts))
    }
    return this.openSessionInner(opts)
  }

  private async openSessionInner(opts: OpenOptions): Promise<AcpOpenSessionResult> {
    if (opts.signal?.aborted) throw new Error('ACP openSession aborted')
    await this.ensureInitialized(opts.signal)
    let sid = ''
    let status: AcpSessionOpenStatus = 'created'
    let resumeFailed = false
    const mcpFingerprint = sessionFingerprint(opts)
    if (opts.resumeId) {
      if (this.closing.isClosing(opts.resumeId) && this.openSessions.has(opts.resumeId)) {
        throw new AcpSessionHandoffError(`ACP session ${opts.resumeId} is quarantined after an unresolved close on pid=${this.pid ?? '?'}`)
      }
      if (this.openSessions.has(opts.resumeId) && this.sessionMcpFingerprints.get(opts.resumeId) === mcpFingerprint) {
        sid = opts.resumeId; status = 'cached'
      } else {
        if (this.openSessions.has(opts.resumeId)) {
          // A frozen catalog or directory grant changed. Confirm close before reopening.
          const prev = this.sessionMcpFingerprints.get(opts.resumeId)
          this.opts.log?.(`[acp] MCP config changed for session ${opts.resumeId} (fingerprint ${prev?.slice(0, 12) ?? 'unknown'} -> ${mcpFingerprint.slice(0, 12)}) — closing cached session and reopening with the new tool catalog`)
          if (!await this.closeSessionConfirmed(opts.resumeId, 10_000, opts.signal)) throw new AcpSessionHandoffError(`ACP session ${opts.resumeId} MCP config changed but the stale-catalog session could not be confirmed closed on pid=${this.pid ?? '?'} — refusing to reuse it`)
        }
        const restored = await restoreAcpSession(this.sessionOpsHost(), opts.resumeId, opts.cwd, opts.addDirs, opts.signal, opts.mcpServers)
        if (restored !== null) { sid = restored.sessionId; status = restored.status }
        else resumeFailed = true
      }
    }
    if (sid === '') {
      const params: Record<string, unknown> = { cwd: opts.cwd, mcpServers: opts.mcpServers ?? [] }
      if (opts.addDirs && opts.addDirs.length > 0) params.additionalDirectories = [...opts.addDirs]
      if (this.supportsSysPromptAppend && opts.systemPromptAppend && opts.systemPromptAppend.trim() !== '') {
        params._meta = { antigravity: { systemPrompt: { append: opts.systemPromptAppend } } }
      }
      const r = await this.request('session/new', params, 30_000, opts.signal)
      sid = typeof r.sessionId === 'string' ? r.sessionId : ''
      if (sid === '') throw new Error('ACP session/new returned empty sessionId')
      this.rememberModels(sid, r)
      if (opts.resumeId && sid !== opts.resumeId) this.rebuiltSessions.add(sid)
    }
    if (status !== 'cached') this.closing.clearTombstone(sid)
    this.openSessions.add(sid); this.sessionMcpFingerprints.set(sid, mcpFingerprint)
    opts.onOpening?.(sid, resumeFailed)
    const reqModel = opts.model?.trim() ?? '', reqEffort = opts.effort?.trim() ?? ''
    const prevConfig = this.sessionConfigs.get(sid) ?? prefillSessionConfigFromCurrentModel(this.sessionCurrentModels.get(sid), this.sessionModels.get(sid), reqModel, reqEffort)
    const nextConfig = await applyAcpSessionConfig(this.sessionOpsHost(), sid, prevConfig, { mode: opts.mode ?? this.opts.permissionMode, model: reqModel, effort: reqEffort }, opts.signal)
    this.sessionConfigs.set(sid, nextConfig)
    const email = await assertProcessIdentity({
      ...(this.opts.expectedEmail === undefined ? {} : { expectedEmail: this.opts.expectedEmail }),
      ...(this.opts.expectedIsolated === true ? { expectedIsolated: true } : {}),
      readAuthEmail: () => this.readAuthEmail(),
      probe: () => (this.identityProbe ??= awaitAuthEvidence(this.logFile, () => this.isAlive())),
      ...(opts.signal === undefined ? {} : { signal: opts.signal }),
    })
    if (email !== null) this.authEmail = email
    return { sessionId: sid, status, resumeFailed, ...(this.observedTier !== undefined ? { planTier: this.observedTier } : {}) }
  }

  async forkSession(opts: {
    sessionId: string; cwd: string; addDirs?: readonly string[]; signal?: AbortSignal
    mcpServers?: readonly AcpStdioMcpServer[]; mode?: PermissionMode; model?: string; effort?: string
  }): Promise<{ sessionId: string; planTier?: AccountPlanTier } | null> {
    await this.ensureInitialized(opts.signal)
    if (!this.supportsSessionFork) return null
    const forked = await forkAcpSession(this.sessionOpsHost(), opts)
    if (!forked) return null
    this.openSessions.add(forked.sessionId); this.sessionMcpFingerprints.set(forked.sessionId, sessionFingerprint(opts))
    if (opts.mode !== undefined || opts.model !== undefined || opts.effort !== undefined) {
      const reqModel = opts.model?.trim() ?? '', reqEffort = opts.effort?.trim() ?? ''
      const prev = this.sessionConfigs.get(forked.sessionId)
        ?? prefillSessionConfigFromCurrentModel(this.sessionCurrentModels.get(forked.sessionId), this.sessionModels.get(forked.sessionId), reqModel, reqEffort)
      this.sessionConfigs.set(forked.sessionId, await applyForkedSessionConfig(this.sessionOpsHost(), forked.sessionId, prev, { mode: opts.mode ?? this.opts.permissionMode, model: reqModel, effort: reqEffort }, opts.signal))
    }
    return { ...forked, ...(this.observedTier !== undefined ? { planTier: this.observedTier } : {}) }
  }

  /** Record advertised model ids, currentModelId and `_meta.antigravity.tier` from session responses. */
  private rememberModels(sid: string, r: Record<string, unknown>): void {
    const advertised = collectAdvertisedModels(r)
    if (advertised.length > 0) {
      this.sessionModels.set(sid, new Set(advertised.map((m) => m.slug)))
      for (const m of advertised) if (m.label !== m.slug || !this.modelLabels.has(m.slug)) this.modelLabels.set(m.slug, m.label)
    }
    const currentModelId = extractCurrentModelId(r)
    if (currentModelId !== undefined) this.sessionCurrentModels.set(sid, currentModelId)
    const tier = parseAcpPlanTier(r)
    if (tier !== undefined) this.observedTier = tier
  }

  async prompt(opts: AcpPromptOptions): Promise<Record<string, unknown>> {
    const effectiveOpts = this.supportsInlineImages ? opts : { ...opts, images: undefined }
    this.activePrompts++
    try {
      return await runAcpTurn(this, effectiveOpts)
    } finally {
      this.activePrompts--
      if (!this.hasActivePrompt()) {
        this.lastUsedAt = Date.now()
        this.emit('idle')
      }
    }
  }

  private clearSessionState(sessionId: string): void {
    this.openSessions.delete(sessionId); this.sessionConfigs.delete(sessionId); this.sessionMcpFingerprints.delete(sessionId)
    this.sessionModels.delete(sessionId); this.sessionCurrentModels.delete(sessionId)
    this.rebuiltSessions.delete(sessionId); this.sessionListeners.delete(sessionId)
    this.permissionHandlers.delete(sessionId); this.permissionDeniers.delete(sessionId)
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.closeSessionConfirmed(sessionId, 10_000)
  }

  /** Fail-closed close for ownership handoff: waits for active prompt settle and confirms `session/close`. */
  async closeSessionConfirmed(sessionId: string, timeoutMs = 3_000, signal?: AbortSignal, opts?: { skipCancel?: boolean }): Promise<boolean> {
    const existing = this.closeRequests.get(sessionId)
    if (existing) return existing
    this.emit('session-closing', sessionId)
    this.closing.markClosing(sessionId, (sid) => this.openSessions.has(sid))
    const close = confirmSessionClose({
      isAlive: () => this.isAlive(),
      hasExited: () => this.hasExited(),
      waitForExit: (ms, sig) => this.waitForExit(ms, sig),
      hasPendingPromptFor: (sid) => this.hasPendingPromptFor(sid),
      cancelSession: (sid) => this.cancelSession(sid),
      waitPromptSettled: (sid, ms, sig) => waitPromptSettledOnEmitter(this, sid, ms, sig),
      requestClose: async (sid, ms, sig) => { await this.request('session/close', { sessionId: sid }, ms, sig) },
      clearSessionState: (sid) => { this.clearSessionState(sid); this.emit('session-closed', sid) },
    }, sessionId, timeoutMs, signal, opts)
    this.closeRequests.set(sessionId, close)
    try { return await close } finally { this.closeRequests.delete(sessionId) }
  }

  /** Graceful close: end stdin and let agy flush SQLite, then kill remainder. */
  async closeGracefully(timeoutMs: number): Promise<void> {
    this.emit('closing')
    if (!this.isAlive()) { this.close(); return }
    try { this.child?.stdin?.end() } catch { /* ignore */ }
    const exited = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs)
      timer.unref?.()
      this.once('exit', () => { clearTimeout(timer); resolve(true) })
    })
    if (!exited) this.close()
    else this.alive = false
  }

  close(): void {
    this.emit('closing')
    this.alive = false
    const c = this.child
    this.initPromise = null
    if (!c) return
    // Keep `child` until close: a late request must fail, not respawn.
    try { c.stdin?.end() } catch { /* ignore */ }
    killTree(c)
  }
}
