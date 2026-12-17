import { processKey, exitDecision, type ProcessRequest, type ExitCause } from './process-policy.ts'
import type { ReadableRecordingLike, ResolvedBackgroundWork } from '../../common/background-types.ts'
import { GEMINI_KEY_ACCOUNT_ID, GEMINI_KEY_ACCOUNT_PREFIX } from '../../common/routing-types.ts'
import { slotGuardStats } from '../../domain/credentials/guards.ts'
import { ActiveWorkGuard } from './active-work.ts'
import { hasSharedAttempt, reachedRouteLimit, pinProcess } from './session-routes.ts'
import { AcpProcess, type AcpProcessOptions } from './client.ts'
import { ownedAcpLogDir } from './ownership.ts'
import { effectiveAcpIdleTtlMs, pickPoolCapacityVictim } from './pool-policy.ts'
import { AcpSessionHandoffError, releaseOtherSessionHolders, SessionClaimLock } from './session-handoff.ts'
import { realStrayDeps, StraySweeper, type StrayDeps } from './strays.ts'
import type {
  AcpDrainClosedInfo,
  AcpDrainExpiredInfo,
  AcpDrainSession,
  AcpPoolOptions,
  DrainingEntry,
  RetainedSession,
} from './pool-types.ts'
export type { AcpDrainClosedInfo, AcpDrainExpiredInfo, AcpDrainSession, AcpPoolOptions } from './pool-types.ts'

/** Diagnostic deadline; expiry is not permission to kill a sibling. */
const DEFAULT_DRAIN_MS = 10 * 60_000
/**
 * How long a closed process gets to flush its own state before the tree is
 * killed. agy keeps its conversation in SQLite; `/F` straight away can cut a
 * write in half.
 */
const GRACEFUL_EXIT_MS = 400

export class AcpSessionPool {
  private readonly procs = new Map<string, AcpProcess>()
  /** Retained sessions keyed by agy session id, remembering the DSH session. */
  private readonly retainedSessions = new Map<string, RetainedSession>()
  private readonly draining = new Map<string, DrainingEntry>()
  /** Discarded/closing processes whose OS exit event has not yet fired. */
  private readonly terminating = new Set<AcpProcess>()
  private readonly maxProcesses: number
  private readonly maxScopedProcesses: number
  private readonly idleTtlMs: number
  private sweepTimer: NodeJS.Timeout | null = null
  /** Stray `agy acp` reaper bookkeeping; null when the sweep is disabled. */
  private readonly straySweeper: StraySweeper | null
  private readonly activeWork: ActiveWorkGuard
  private readonly sessionClaims = new SessionClaimLock()
  private drainSeq = 0
  private slotOverwriteDetectedCount = 0
  private lastSlotRecoveryAt: number | null = null

  constructor(private readonly opts: AcpPoolOptions) {
    this.maxProcesses = opts.maxProcesses ?? 4
    this.maxScopedProcesses = opts.maxScopedProcesses ?? Math.max(4, this.maxProcesses)
    this.idleTtlMs = opts.idleTtlMs ?? 15 * 60_000
    const strays: StrayDeps | null = opts.strays === undefined
      ? (process.env.NODE_TEST_CONTEXT === undefined ? realStrayDeps() : null)
      : opts.strays
    this.straySweeper = strays === null ? null : new StraySweeper(
      strays,
      (m) => this.opts.log?.(m),
      {
        // A candidate must PROVE this plugin spawned it (its `--log-file`
        // points into our own log directory). A sibling plugin's `agy acp` in
        // the same DSH host is never ours to kill.
        ownedLogDir: ownedAcpLogDir(),
        requireOwnership: this.reapStraysEnabled(),
      },
    )
    this.activeWork = new ActiveWorkGuard(strays, opts.isArchived, (m) => this.opts.log?.(m))
  }

  /**
   * Whether the stray reaper may kill anything at all. `reapStrayAcp: false`
   * is the escape hatch for a host where the reaper misbehaves; the default
   * keeps the leak protection from 2026-11-23 (a forgotten `agy acp` holds the
   * credential slot and six MCP children forever).
   */
  private reapStraysEnabled(): boolean {
    try {
      return this.opts.cfg().reapStrayAcp !== false
    } catch {
      return true
    }
  }

  private ensureSweepTimer(): void {
    if (this.sweepTimer !== null) return
    this.sweepTimer = setInterval(() => this.evictIdle(), 60_000)
    this.sweepTimer.unref?.()
  }

  private stopSweepTimerIfEmpty(): void {
    if (this.procs.size === 0 && this.draining.size === 0 && this.sweepTimer !== null) {
      clearInterval(this.sweepTimer)
      this.sweepTimer = null
      this.fireIdle()
    }
  }

  private fireIdle(): void {
    try { this.opts.onIdle?.() } catch { /* a failing idle hook must not break the pool */ }
  }

  private readonly drainingSessions = new WeakSet<AcpProcess>()
  private readonly generations = new WeakMap<AcpProcess, string>()
  private disposed = false

  private drainBudgetMs(): number {
    let minutes = 0
    try { minutes = this.opts.cfg().backgroundWakeupTtlMinutes } catch { minutes = 0 }
    return minutes > 0 ? minutes * 60_000 : DEFAULT_DRAIN_MS
  }

  /**
   * Stop routing NEW requests to `key` while leaving the process alive so its
   * in-flight background work (scheduled timers, subagents, long commands) can
   * still report. Closing it outright would silently kill those tasks.
   */
  private drain(key: string, proc: AcpProcess, reason: string): void {
    const startedAt = Date.now()
    this.procs.delete(key)
    const sessions = this.sessionsOn(proc)
    this.drainSeq += 1
    // Keyed by a unique id, NOT by the pool key: the same account can be
    // drained twice (switch away, run background work again, switch again) and
    // keying by `key` used to overwrite — and orphan — the earlier entry.
    this.draining.set(`drain-${this.drainSeq}`, {
      id: `drain-${this.drainSeq}`,
      key,
      proc,
      startedAt,
      deadline: startedAt + this.drainBudgetMs(),
      reason,
      sessions,
    })
    proc.lastUsedAt = startedAt
    this.opts.log?.(`[acp-pool] draining ${key} (${reason}) — background work keeps running`)
  }

  acquireProcess(req: ProcessRequest): AcpProcess {
    if (this.disposed) throw new AcpSessionHandoffError('ACP pool is closed')
    if (process.platform === 'win32' && req.usesSharedSlot === true) {
      this.evictOtherAccounts(req.accountId)
    }
    const key = processKey(req)
    const existing = this.procs.get(key)
    if (existing && (existing.isAlive() || (existing.pid === null && hasSharedAttempt(existing)))) {
      existing.lastUsedAt = Date.now()
      return existing
    }
    if (existing) this.requestExit(existing, 'opening')
    // Limit accumulated drains without constraining compatible sessions on a healthy child.
    if (this.draining.size >= Math.max(4, this.maxProcesses * 2)) throw new AcpSessionHandoffError('ACP pool is draining')

    while (this.procs.size >= this.maxProcesses) {
      const victimKey = this.pickCapacityVictim()
      if (victimKey === null) break
      const victim = this.procs.get(victimKey)
      if (!victim) break
      if (!this.requestExit(victim, 'capacity')) break
    }

    const procOpts: AcpProcessOptions = {
      bin: req.bin,
      cwd: req.cwd,
      ...(req.env ? { env: req.env } : {}),
      permissionMode: req.mode,
      sandbox: req.sandbox,
      ...(req.agent ? { agent: req.agent } : {}),
      ...(req.addDirs && req.addDirs.length > 0 ? { addDirs: req.addDirs } : {}),
      ...(req.preemptAutoUpdate !== undefined ? { preemptAutoUpdate: req.preemptAutoUpdate } : {}),
      ...(req.expectedEmail ? { expectedEmail: req.expectedEmail } : {}),
      ...(req.expectedIsolated === true ? { expectedIsolated: true } : {}),
      ...(this.opts.log ? { log: this.opts.log } : {}),
    }
    const proc = this.opts.createProcess ? this.opts.createProcess(procOpts) : new AcpProcess(procOpts)
    this.generations.set(proc, key)
    if (typeof (proc as { on?: unknown }).on === 'function') {
      const recycle = () => {
        if (reachedRouteLimit(proc, this.opts.maxSessionRoutes) && !hasSharedAttempt(proc)) this.evictIdle()
      }
      const idle = () => { this.closeFinishedDrains(); recycle() }
      proc.on('idle', idle)
      proc.on('routes-idle', idle)
    }
    proc.once('exit', () => {
      this.generations.delete(proc)
      this.activeWork.noteProcessExit(proc.pid)
      this.terminating.delete(proc)
      if (this.procs.get(key) === proc) this.procs.delete(key)
      for (const [id, entry] of [...this.draining.entries()]) {
        if (entry.proc === proc) this.draining.delete(id)
      }
      this.stopSweepTimerIfEmpty()
    })
    this.procs.set(key, proc)
    this.ensureSweepTimer()
    return proc
  }

  /**
   * Oldest process first: idle un-scoped > retained un-scoped; idle `|scope:` /
   * `|session:` peers are evicted once the bridged bound is reached (issue #271 item 3).
   * Busy peers, peers with live worker children and protected sessions are
   * never candidates.
   */
  private pickCapacityVictim(): string | null {
    return pickPoolCapacityVictim(this.procs.entries(), {
      maxProcesses: this.maxProcesses,
      maxBridgedProcesses: this.maxScopedProcesses,
      size: this.procs.size,
      isRetained: (p) => this.hasProtectedSession(p),
      isBusy: (p) => hasSharedAttempt(p) || this.activeWork.hasRecentWorkerChildren(p.pid),
    })
  }

  assertGeneration(proc: AcpProcess): void {
    if (!this.generations.has(proc) || this.terminating.has(proc)) {
      throw new AcpSessionHandoffError('ACP child generation was retired during session open')
    }
  }

  private occupied(proc: AcpProcess, now: number): boolean {
    return !!(proc.isBusy || proc.hasActivePrompt?.() || hasSharedAttempt(proc) ||
      this.hasProtectedSession(proc, now) || this.activeWork.hasRecentWorkerChildren(proc.pid))
  }

  // Object identity is the generation. A late callback must never evict a replacement by key.
  private requestExit(proc: AcpProcess, cause: ExitCause, now = Date.now()): boolean {
    const key = this.generations.get(proc)
    if (!key) return false
    const drain = [...this.draining.values()].find(entry => entry.proc === proc)
    if (this.procs.get(key) !== proc && !drain) return false
    const occupied = this.occupied(proc, now)
    const action = exitDecision(proc, cause, occupied)
    if (action === 'keep') return false
    if (action === 'drain') {
      if (!drain) this.drain(key, proc, cause)
      if (!occupied && !this.drainingSessions.has(proc)) this.closeResidents(proc)
      return !drain
    }
    if (drain) this.draining.delete(drain.id)
    if (this.procs.get(key) === proc) this.procs.delete(key)
    if (action !== 'exited') {
      this.terminating.add(proc)
      if (action === 'revoke' || !proc.isAlive() || !proc.closeGracefully) proc.close()
      else void proc.closeGracefully(GRACEFUL_EXIT_MS).catch(() => { if (!proc.hasExited?.()) proc.close() })
    }
    if (drain) this.fireDrainClosed([key], drain.sessions, drain.reason, false)
    return true
  }

  private closeResidents(proc: AcpProcess): void {
    this.drainingSessions.add(proc)
    void (async () => {
      for (const sid of proc.residentIds) {
        if (!this.generations.has(proc) || this.terminating.has(proc) || this.occupied(proc, Date.now())) return
        if (!await proc.closeSessionConfirmed(sid)) return
      }
      if (!proc.sessionCount) this.requestExit(proc, 'drain')
    })().catch(() => this.opts.log?.('[acp] close not confirmed; keeping draining owner'))
      .finally(() => this.drainingSessions.delete(proc))
  }

  /**
   * Pre-warm one idle ACP process for the given account/mode key so the next
   * turn adopts an already-initialized stdio server with zero startup delay.
   * Performs only the local JSON-RPC `initialize` handshake (zero model calls).
   */
  async warmSpare(req: ProcessRequest): Promise<boolean> {
    const key = processKey(req)
    const existing = this.procs.get(key)
    if (existing && existing.isAlive()) return true
    try {
      const proc = this.acquireProcess(req)
      const pin = pinProcess(proc)
      try { await proc.ensureInitialized(); return this.procs.get(key) === proc && proc.isAlive() }
      finally { pin.release() }
    } catch {
      return false
    }
  }

  private evictMatching(match: (key: string) => boolean, reason: ExitCause): number {
    const candidates = [...this.procs.entries()]
    if (reason === 'deleted' || reason === 'shutdown') {
      for (const entry of this.draining.values()) candidates.push([entry.key, entry.proc])
    }
    let evicted = 0
    for (const [k, p] of candidates) if (match(k) && this.requestExit(p, reason)) evicted++
    this.stopSweepTimerIfEmpty()
    return evicted
  }

  evictOtherAccounts(keepAccountId?: string): number {
    const prefix = `${keepAccountId || 'primary'}|`
    return this.evictMatching((k) => !k.startsWith(prefix), 'account-switch')
  }

  evictGeminiKeys(force = false): number {
    const matchesKey = (k: string) => k.startsWith(GEMINI_KEY_ACCOUNT_ID + '|') || k.startsWith(GEMINI_KEY_ACCOUNT_PREFIX)
    return this.evictMatching(matchesKey, force ? 'deleted' : 'mode-switch')
  }

  /**
   * Evict cached ACP processes belonging to a specific account (e.g. after
   * re-auth or deletion). With `force = true`, both live (including retained)
   * and already-draining processes are closed immediately.
   */
  evictAccount(accountId?: string, force = false): number {
    const prefix = `${accountId || 'primary'}|`
    return this.evictMatching(k => k.startsWith(prefix), force ? 'deleted' : 'reauth')
  }

  /**
   * Hold a session open across turns so its background work can still report.
   * `sessionKey` is the DSH session the user sees; drain notices need it
   * because the agy session id means nothing to the transcript service.
   */
  retainSession(acpSessionId: string, sessionKey = ''): () => void {
    if (acpSessionId === '') return () => {}
    const cur = this.retainedSessions.get(acpSessionId)
    if (cur) {
      cur.count += 1
      if (sessionKey !== '' && cur.sessionKey === '') cur.sessionKey = sessionKey
    } else {
      this.retainedSessions.set(acpSessionId, { acpSessionId, sessionKey, count: 1 })
    }
    let released = false
    return () => {
      if (released) return
      released = true
      const live = this.retainedSessions.get(acpSessionId)
      if (live) {
        if (live.count <= 1) this.retainedSessions.delete(acpSessionId)
        else live.count -= 1
      }
      this.closeFinishedDrains()
    }
  }

  noteAttemptSettled(
    sid: string,
    sessionKey: string,
    rec: ReadableRecordingLike,
    accountHome?: string,
    now = Date.now(),
    resolvedInTurn?: ResolvedBackgroundWork,
  ): void {
    this.activeWork.noteAttemptSettled(sid, sessionKey, rec, accountHome, now, resolvedInTurn)
  }
  isSessionProtected(acpSessionId: string, now = Date.now()): boolean {
    return this.retainedSessions.has(acpSessionId) || this.activeWork.isSessionProtected(acpSessionId, now)
  }
  hasActiveWorkForSession(sessionKey: string, now = Date.now()): boolean {
    return this.activeWork.hasProtectedDshSession(sessionKey, now)
  }
  private hasProtectedSession(proc: AcpProcess, now = Date.now()): boolean {
    return this.hasRetainedSession(proc) || this.activeWork.hasProtectedSession(proc, now)
  }

  private hasRetainedSession(proc: AcpProcess): boolean {
    if (this.retainedSessions.size === 0) return false
    const fn = (proc as unknown as { hasOpenSession?: (sid: string) => boolean }).hasOpenSession
    if (typeof fn !== 'function') return false
    for (const sid of this.retainedSessions.keys()) {
      if (proc.hasOpenSession(sid)) return true
    }
    return false
  }

  /** Retained sessions that still have an open session on `proc`. */
  private sessionsOn(proc: AcpProcess): AcpDrainSession[] {
    const out: AcpDrainSession[] = []
    for (const [sid, info] of this.retainedSessions) {
      if (proc.hasOpenSession(sid)) out.push({ acpSessionId: sid, sessionKey: info.sessionKey })
    }
    return out
  }

  private fireDrainClosed(keys: readonly string[], targets: readonly AcpDrainSession[], reason: string, expired: boolean): void {
    try {
      this.opts.onDrainClosed?.({ keys, sessions: targets.map((t) => t.acpSessionId), targets, reason, expired })
    } catch { /* a failing hook must not break the pool sweep */ }
  }

  /** Draining processes whose last retained session let go can be closed at once. */
  private closeFinishedDrains(now = Date.now()): number {
    let closed = 0
    for (const entry of [...this.draining.values()]) {
      if (this.requestExit(entry.proc, 'drain', now)) { closed++; continue }
      if (now >= entry.deadline) {
        entry.deadline = Infinity
        this.opts.log?.('[acp-pool] drain overdue; preserving occupied process')
        const targets = this.sessionsOn(entry.proc)
        try {
          this.opts.onDrainExpired?.({ keys: [entry.key], sessions: targets.map(t => t.acpSessionId), targets, reason: entry.reason })
        } catch { /* diagnostics cannot affect ownership */ }
      }
    }
    this.stopSweepTimerIfEmpty()
    return closed
  }

  /** Pids this pool still owns: live + draining. Never stray-killed. */
  private trackedPids(): Set<number> {
    const out = new Set<number>()
    for (const proc of this.procs.values()) {
      if (proc.pid !== null && proc.pid !== undefined) out.add(proc.pid)
    }
    for (const entry of this.draining.values()) {
      if (entry.proc.pid !== null && entry.proc.pid !== undefined) out.add(entry.proc.pid)
    }
    for (const proc of this.terminating) if (proc.pid != null) out.add(proc.pid)
    return out
  }

  // A live turn or standing background work is never idle; otherwise check live worker children before evicting.
  private shouldEvict(p: AcpProcess, now: number): boolean {
    if (p.isBusy || p.hasActivePrompt?.() === true || hasSharedAttempt(p)) { p.lastUsedAt = now; return false }
    const ttlMs = effectiveAcpIdleTtlMs(this.idleTtlMs, this.opts.cfg().agyIdleKillMs)
    return (now - p.lastUsedAt > ttlMs || reachedRouteLimit(p, this.opts.maxSessionRoutes)) && !this.hasProtectedSession(p, now)
  }
  evictIdle(now = Date.now()): number {
    let evicted = 0
    const candidates: Array<[string, AcpProcess]> = []
    for (const [k, p] of [...this.procs.entries()]) {
      if (!p.isAlive()) { if (this.requestExit(p, 'idle', now)) evicted++; continue }
      if (this.shouldEvict(p, now)) candidates.push([k, p])
    }
    evicted += this.activeWork.reconcileIdleCandidates(candidates, now, {
      canEvict: (k, p, ts) => this.procs.get(k) === p && p.isAlive() && this.shouldEvict(p, ts),
      evict: (k, p, ts) => {
        this.opts.log?.(`[acp-pool] evicting idle pid=${p.pid} after ${Math.floor((ts - p.lastUsedAt) / 1_000)}s`)
        this.requestExit(p, 'idle', ts)
        this.stopSweepTimerIfEmpty()
      },
    })
    evicted += this.closeFinishedDrains(now)
    evicted += this.straySweeper?.reap(now, () => this.trackedPids()) ?? 0
    this.stopSweepTimerIfEmpty()
    return evicted
  }

  openingFailed(proc: AcpProcess, reason: 'mismatch' | 'unproven' | 'unauthenticated' | 'opening'): void {
    if (reason !== 'opening' || !proc.isAlive() || !proc.sessionCount) this.requestExit(proc, reason)
  }

  /** A local failure owns one SID. Leave healthy siblings in the accepting pool. */
  async retireSession(proc: AcpProcess, sid: string, reason: 'timeout' | 'busy-leftover' | 'empty-fallback' | 'aux' | 'opening'): Promise<void> {
    if (!this.generations.has(proc) || this.terminating.has(proc) || this.isSessionProtected(sid)) return
    this.opts.log?.(`[acp] retiring session (${reason})`)
    if (proc.closeSessionConfirmed) {
      const confirmed = await proc.closeSessionConfirmed(sid).catch(() => false)
      if (!confirmed) this.opts.log?.('[acp] unconfirmed session close; retaining quarantined owner')
    } else if (proc.closeSession) await proc.closeSession(sid)
    else if (proc.sessionCount <= 1) this.requestExit(proc, 'opening')
  }

  /** Pool-local per-session claim serializing release -> openSession({ resumeId }). */
  withSessionClaim<T>(sessionId: string, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    return this.sessionClaims.run(sessionId, signal, fn)
  }

  /**
   * Cancel + confirm-close `sessionId` on any OTHER resident/draining/terminating peer
   * in this pool before `except` resumes it (awaits real OS exit on forced kills).
   */
  async releaseSessionOwnership(sessionId: string, except?: AcpProcess, signal?: AbortSignal): Promise<number> {
    const candidates = [...this.procs.values(), ...[...this.draining.values()].map((e) => e.proc), ...this.terminating]
    const released = await releaseOtherSessionHolders(candidates, sessionId, {
      ...(except ? { except } : {}), ...(signal ? { signal } : {}), ...(this.opts.log ? { log: this.opts.log } : {}),
      forceTerminate: p => p.hasOpenSession(sessionId) && this.requestExit(p, 'handoff'),
    })
    if (released > 0) this.closeFinishedDrains()
    return released
  }

  /** Record that the credential slot was found holding a foreign account. */
  noteSlotOverwrite(): void { this.slotOverwriteDetectedCount += 1 }
  /** Record that the primary credential was re-asserted into the slot. */
  noteSlotRecovery(at = Date.now()): void { this.lastSlotRecoveryAt = at }

  status(): {
    activeProcesses: number
    sessions: number
    keys: readonly string[]
    drainingProcesses: number
    drainingKeys: readonly string[]
    /** `agy acp` children this host spawned that the pool no longer owns. */
    strayProcesses: number
    strayPids: readonly number[]
    /** Total strays killed since pool creation. */
    reapedStrays: number
    slotOverwriteDetectedCount: number
    lastSlotRecoveryAt: number | null
    availableCommands?: readonly import('./protocol.ts').AvailableCommand[]
  } {
    let sessions = 0
    const keys: string[] = []
    const cmdMap = new Map<string, import('./protocol.ts').AvailableCommand>()
    for (const [k, p] of this.procs) {
      if (!p.isAlive()) continue
      sessions += p.sessionCount
      keys.push(k.split('|startup:')[0]!)
      for (const c of p.advertisedCommands ?? []) cmdMap.set(c.name, c)
    }
    const drainingKeys = [...this.draining.values()].map((e) => e.key.split('|startup:')[0]!)
    // Never blocks on the real (async) table read: hands back the last
    // observation and refreshes it in the background (issue #229). Strays are
    // only killed from an empty pool; a stray is a DIRECT child of this host, so
    // a second DSH instance or a terminal `agy` is never a target.
    const strayPids = this.straySweeper?.observe(Date.now(), () => this.trackedPids(), this.procs.size === 0 && this.draining.size === 0) ?? []
    // The credential-slot state machine observes overwrites/recoveries itself;
    // report the union so a host-level recovery is visible from this endpoint.
    const guards = slotGuardStats()
    return {
      activeProcesses: keys.length,
      sessions,
      keys,
      drainingProcesses: drainingKeys.length,
      drainingKeys,
      strayProcesses: strayPids.length,
      strayPids: [...strayPids],
      reapedStrays: this.straySweeper?.reapedTotal() ?? 0,
      slotOverwriteDetectedCount: Math.max(this.slotOverwriteDetectedCount, guards.overwriteDetected),
      lastSlotRecoveryAt: Math.max(this.lastSlotRecoveryAt ?? 0, guards.lastRecoveryAt ?? 0) || null,
      availableCommands: [...cmdMap.values()],
    }
  }

  async forkSession(opts: {
    sessionId: string
    cwd: string
    addDirs?: readonly string[]
    signal?: AbortSignal
  }): Promise<{ sessionId: string; planTier?: import('../../common/pool-types.ts').AccountPlanTier } | null> {
    const alive = [...this.procs.values()].filter((p) => p.isAlive())
    // An unrelated fork-capable child may belong to another account or sandbox.
    const holder = alive.find(p => p.hasOpenSession(opts.sessionId) && p.canForkSession)
    if (!holder) return null
    const pin = pinProcess(holder, opts.sessionId)
    try {
      const result = await holder.forkSession(opts)
      return this.generations.has(holder) && !this.terminating.has(holder) ? result : null
    } catch { return null } finally { pin.release() }
  }

  dispose(): void {
    this.straySweeper?.dispose(); this.activeWork.dispose()
    if (this.sweepTimer) { clearInterval(this.sweepTimer); this.sweepTimer = null }
    this.disposed = true
    this.evictMatching(() => true, 'shutdown')
  }
}
