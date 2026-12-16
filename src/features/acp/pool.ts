import { createHash } from 'node:crypto'
import type { ReadableRecordingLike, ResolvedBackgroundWork } from '../../common/background-types.ts'
import type { PermissionMode } from '../../common/types.ts'
import { GEMINI_KEY_ACCOUNT_ID, GEMINI_KEY_ACCOUNT_PREFIX } from '../../common/routing-types.ts'
import { isWslUncPath } from '../../domain/credentials/docs.ts'
import { slotGuardStats } from '../../domain/credentials/guards.ts'
import { ActiveWorkGuard } from './active-work.ts'
import { hasSharedAttempt, reachedRouteLimit } from './session-routes.ts'
import { AcpProcess, type AcpProcessOptions } from './client.ts'
import { ownedAcpLogDir } from './ownership.ts'
import { effectiveAcpIdleTtlMs, pickPoolCapacityVictim } from './pool-policy.ts'
import { releaseOtherSessionHolders, SessionClaimLock } from './session-handoff.ts'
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

/** Default grace window before a draining process is force-closed. */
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

  private keyFor(opts: { env?: NodeJS.ProcessEnv; sessionKey?: string; accountId?: string; mode: PermissionMode; sandbox: boolean; agent: string; settingsTag?: string; cwd?: string }): string {
    const scope = opts.env?.DSH_MCP_ROUTE
    const wsl = process.platform === 'win32' && isWslUncPath(opts.cwd) ? '|wsl' : ''
    const base = `${opts.accountId || 'primary'}|${opts.mode}|${opts.sandbox ? '1' : '0'}|${opts.agent}|${opts.settingsTag ?? ''}${wsl}`
    if (!scope) return base
    const sessionId = opts.sessionKey?.trim() || ''
    return base + (sessionId !== '' ? '|session:' + createHash('sha256').update(sessionId).digest('hex') : '|scope:' + createHash('sha256').update(scope).digest('hex'))
  }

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

  acquireProcess(req: {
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
    settingsTag?: string // different startup settings must not reuse this process
  }): AcpProcess {
    if (process.platform === 'win32' && req.usesSharedSlot === true) {
      this.evictOtherAccounts(req.accountId)
    }
    const key = this.keyFor(req)
    const existing = this.procs.get(key)
    if (existing && existing.isAlive()) {
      existing.lastUsedAt = Date.now()
      return existing
    }
    if (existing) this.procs.delete(key)

    while (this.procs.size >= this.maxProcesses) {
      const victimKey = this.pickCapacityVictim()
      if (victimKey === null) break
      const victim = this.procs.get(victimKey)
      if (!victim) break
      this.procs.delete(victimKey)
      if (this.hasProtectedSession(victim)) {
        this.drain(victimKey, victim, 'capacity')
      } else {
        this.closeProc(victim, false)
      }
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
    if (typeof (proc as { on?: unknown }).on === 'function') {
      const recycle = () => {
        if (reachedRouteLimit(proc, this.opts.maxSessionRoutes) && !hasSharedAttempt(proc)) this.evictIdle()
      }
      proc.on('idle', () => { this.closeFinishedDrains(); recycle() })
      proc.on('routes-idle', recycle)
    }
    proc.once('exit', () => {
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

  private closeProc(proc: AcpProcess, force: boolean): void {
    const exited = typeof proc.hasExited === 'function' ? proc.hasExited() : !proc.isAlive()
    if (!exited) this.terminating.add(proc)
    if (force || !proc.isAlive()) { proc.close(); return }
    const graceful = (proc as { closeGracefully?: (ms: number) => Promise<void> }).closeGracefully
    if (typeof graceful === 'function') {
      void graceful.call(proc, GRACEFUL_EXIT_MS).catch(() => { try { proc.close() } catch { /* already gone */ } })
      return
    }
    proc.close()
  }

  /**
   * Pre-warm one idle ACP process for the given account/mode key so the next
   * turn adopts an already-initialized stdio server with zero startup delay.
   * Performs only the local JSON-RPC `initialize` handshake (zero model calls).
   */
  async warmSpare(req: {
    bin: string
    cwd: string
    env?: NodeJS.ProcessEnv
    accountId?: string
    mode: PermissionMode
    sandbox: boolean
    agent: string
    addDirs?: readonly string[]
    preemptAutoUpdate?: boolean
    expectedEmail?: string
    usesSharedSlot?: boolean
  }): Promise<boolean> {
    const key = this.keyFor(req)
    const existing = this.procs.get(key)
    if (existing && existing.isAlive()) return true
    try {
      const proc = this.acquireProcess(req)
      await proc.ensureInitialized()
      return proc.isAlive()
    } catch {
      return false
    }
  }

  private evictMatching(match: (key: string) => boolean, reason: string): number {
    let evicted = 0
    for (const [k, p] of [...this.procs.entries()]) {
      if (!match(k)) continue
      if (this.hasProtectedSession(p)) this.drain(k, p, reason)
      else {
        this.procs.delete(k)
        this.closeProc(p, false)
      }
      evicted++
    }
    if (evicted > 0) this.ensureSweepTimer()
    return evicted
  }

  evictOtherAccounts(keepAccountId?: string): number {
    const prefix = `${keepAccountId || 'primary'}|`
    return this.evictMatching((k) => !k.startsWith(prefix), 'account-switch')
  }

  private forceEvictMatching(pred: (k: string) => boolean): number {
    let evicted = 0
    for (const [k, p] of [...this.procs.entries()]) {
      if (!pred(k)) continue
      this.procs.delete(k)
      this.closeProc(p, true)
      evicted++
    }
    for (const [id, entry] of [...this.draining.entries()]) {
      if (!pred(entry.key)) continue
      this.draining.delete(id)
      this.closeProc(entry.proc, true)
      evicted++
    }
    this.stopSweepTimerIfEmpty()
    return evicted
  }

  evictGeminiKeys(force = false): number {
    const matchesKey = (k: string) => k.startsWith(GEMINI_KEY_ACCOUNT_ID + '|') || k.startsWith(GEMINI_KEY_ACCOUNT_PREFIX)
    return force ? this.forceEvictMatching(matchesKey) : this.evictMatching(matchesKey, 'mode-switch')
  }

  /**
   * Evict cached ACP processes belonging to a specific account (e.g. after
   * re-auth or deletion). With `force = true`, both live (including retained)
   * and already-draining processes are closed immediately.
   */
  evictAccount(accountId?: string, force = false): number {
    const prefix = `${accountId || 'primary'}|`
    return force
      ? this.forceEvictMatching((k) => k.startsWith(prefix))
      : this.evictMatching((k) => k.startsWith(prefix), 'reauth')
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
    for (const [id, entry] of [...this.draining.entries()]) {
      if (!entry.proc.isAlive()) {
        this.draining.delete(id)
        continue
      }
      if (!hasSharedAttempt(entry.proc) && !this.hasProtectedSession(entry.proc, now) && entry.proc.hasActivePrompt?.() !== true) {
        this.draining.delete(id)
        const targets = entry.sessions
        this.closeProc(entry.proc, false)
        this.opts.log?.(`[acp-pool] closed drained ${entry.key} — no background work left`)
        this.fireDrainClosed([entry.key], targets, entry.reason, false)
        closed++
      } else if (now >= entry.deadline) {
        this.draining.delete(id)
        const targets = entry.sessions
        this.closeProc(entry.proc, true)
        this.opts.log?.(`[acp-pool] drained ${entry.key} hit its ${Math.round((now - entry.startedAt) / 1000)}s budget — force-closed`)
        try {
          this.opts.onDrainExpired?.({ keys: [entry.key], sessions: targets.map((t) => t.acpSessionId), targets, reason: entry.reason })
        } catch { /* a failing notice hook must not break the pool sweep */ }
        this.fireDrainClosed([entry.key], targets, entry.reason, true)
        closed++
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
      if (!p.isAlive()) { this.procs.delete(k); this.closeProc(p, false); evicted++; continue }
      if (this.shouldEvict(p, now)) candidates.push([k, p])
    }
    evicted += this.activeWork.reconcileIdleCandidates(candidates, now, {
      canEvict: (k, p, ts) => this.procs.get(k) === p && p.isAlive() && this.shouldEvict(p, ts),
      evict: (k, p, ts) => {
        this.opts.log?.(`[acp-pool] evicting idle pid=${p.pid} after ${Math.floor((ts - p.lastUsedAt) / 1_000)}s`)
        this.procs.delete(k)
        this.closeProc(p, false)
        this.stopSweepTimerIfEmpty()
      },
    })
    evicted += this.closeFinishedDrains(now)
    evicted += this.straySweeper?.reap(now, () => this.trackedPids()) ?? 0
    this.stopSweepTimerIfEmpty()
    return evicted
  }

  /** Stop routing new turns to `proc`; drain while sibling prompts run, else discard immediately. */
  retireProcess(proc: AcpProcess, reason = 'retire'): void {
    if (proc.isAlive() && (proc.hasActivePrompt?.() === true || hasSharedAttempt(proc))) {
      for (const entry of this.draining.values()) if (entry.proc === proc) return
      let procKey = 'retired'
      for (const [k, p] of this.procs) if (p === proc) { procKey = k; break }
      this.drain(procKey, proc, reason)
      this.ensureSweepTimer()
      return
    }
    this.discardProcess(proc)
  }

  /** Drop a broken process immediately and free its pool slot. */
  discardProcess(proc: AcpProcess): void {
    for (const [k, p] of [...this.procs.entries()]) {
      if (p === proc) this.procs.delete(k)
    }
    for (const [id, entry] of [...this.draining.entries()]) {
      if (entry.proc === proc) this.draining.delete(id)
    }
    this.closeProc(proc, true)
    this.stopSweepTimerIfEmpty()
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
      forceTerminate: (p) => this.discardProcess(p),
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
      keys.push(k)
      for (const c of p.advertisedCommands ?? []) cmdMap.set(c.name, c)
    }
    const drainingKeys = [...this.draining.values()].map((e) => e.key)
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
    const holder = alive.find((p) => p.hasOpenSession(opts.sessionId))
      ?? alive.find((p) => p.canForkSession)
    if (!holder) return null
    return holder.forkSession(opts).catch(() => null)
  }

  dispose(): void {
    this.straySweeper?.dispose(); this.activeWork.dispose()
    if (this.sweepTimer) { clearInterval(this.sweepTimer); this.sweepTimer = null }
    for (const p of this.procs.values()) p.close(); this.procs.clear()
    for (const entry of this.draining.values()) entry.proc.close(); this.draining.clear()
    this.terminating.clear()
  }
}
