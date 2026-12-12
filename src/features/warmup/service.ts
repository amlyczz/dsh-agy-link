// WarmupService: Smart 7-day weekly quota reset warmup via official `agy` CLI.
//
// RISK-CONTROL INVARIANT (First Priority — Anti-Ban):
// Warmup probes NEVER make direct Node.js (`undici`) HTTP calls to Google's
// internal inference endpoints, NEVER spoof headers, and NEVER send chimeric
// metadata. Every probe executes through the official `agy` Go binary in
// read-only `--mode plan` with genuine Go TLS fingerprints and isolated account
// environments (including Windows `acquireCredentialSlot` protection).
import { accountPollSuppressed, modelFamilyOf, type ManagedAccount } from '../../common/pool-types.ts'
import { isAccountCriticalAuth, isFamilyCooling } from '../../common/quota-bench.ts'
import type { PluginConfig } from '../../common/types.ts'
import type {
  WarmupAuditEntry,
  WarmupLastRunSnapshot,
  WarmupStatusSnapshot,
} from '../../common/warmup-types.ts'
import type { AccountPoolManager } from '../../host/pool.ts'
import type { QuotaService } from '../../host/quota.ts'
import {
  deriveWarmupAccountStates,
  summarizeAccountOutcome,
  type AccountWarmupOutcome,
} from './account-state.ts'
import { WarmupHistoryStore } from './history.ts'
import {
  runWarmupProbe,
  type WarmupCliDeps,
  type WarmupProbeContext,
  type WarmupProbeResult,
} from './probe.ts'
import {
  detectSlidingIdleReset,
  localDayKey,
  isDailyScheduleDue,
  isIntervalScheduleDue,
  type ResetObservation,
} from './schedule.ts'
import {
  FAILURE_BACKOFF_MS,
  isModelUnavailableError,
  FOUR_HOURS_MS,
  planWarmupTargets,
  skippedWarmupResult,
  warmupAccountGapMs,
  warmupDelayMs,
  type WarmupResult,
  type WarmupTarget,
} from './policy.ts'
import { MAX_RECENT_HISTORY, refreshWarmedAccountsStaggered, summarizeWarmupRun } from './run-summary.ts'

export class WarmupService {
  readonly history: WarmupHistoryStore
  private activeScope: 'all' | string | null = null
  private activeAccountIds: string[] = []
  private currentAccountId: string | null = null
  private activeStartedAt: number | null = null
  private activeCompleted = 0
  private activeTotal = 0
  private lastRun: WarmupLastRunSnapshot | null = null
  private readonly recentHistory: WarmupAuditEntry[] = []
  private readonly resetObservations = new Map<string, ResetObservation>()
  private readonly slidingIdleKeys = new Set<string>()
  private readonly lastAccountOutcomes = new Map<string, AccountWarmupOutcome>()

  constructor(
    private readonly pool: AccountPoolManager,
    private readonly _quota?: QuotaService,
    private readonly globalProxy: () => string = () => '',
    private readonly _agyVersion: () => string | null = () => null,
    private readonly config: () => PluginConfig = () => ({} as PluginConfig),
    private readonly log: (msg: string) => void = () => undefined,
    historyStore?: WarmupHistoryStore,
    private readonly cliDeps: WarmupCliDeps = {},
  ) {
    void this._quota
    void this._agyVersion
    this.history = historyStore ?? new WarmupHistoryStore()
  }

  private probeContext(): WarmupProbeContext {
    const quota = this._quota
    return {
      pool: this.pool,
      cfg: this.config,
      proxy: this.globalProxy,
      agyVersion: this._agyVersion,
      log: this.log,
      ...(typeof quota?.getValidAccessToken === 'function'
        ? { prepareToken: async (acc: ManagedAccount) => (await quota.getValidAccessToken(acc, 5 * 60_000)) !== null }
        : {}),
      ...(this.cliDeps.bin !== undefined ? { bin: this.cliDeps.bin } : {}),
    }
  }

  /** Probe one model through the official CLI (see ./probe.ts for the policy). */
  async probeModel(account: ManagedAccount, modelName: string): Promise<WarmupProbeResult> {
    return runWarmupProbe(this.probeContext(), this.cliDeps, account, modelName)
  }

  /** Explicit single-model request (manual trigger). Never marks authRequired on non-terminal errors. */
  private async warmupExplicitModel(
    account: ManagedAccount,
    model: string,
    force: boolean,
    now: number,
  ): Promise<WarmupResult> {
    const identity = account.email || account.id
    const manualKey = `${identity}:${model}:100`
    const manualFailureKey = `${manualKey}:failed`
    if (!force && this.history.checkCooldown(manualKey, FOUR_HOURS_MS, now)) {
      return skippedWarmupResult(account, model, 'Model in 4-hour warmup cooldown')
    }
    if (!force && this.history.checkCooldown(manualFailureKey, FAILURE_BACKOFF_MS, now)) {
      return skippedWarmupResult(account, model, 'Recent warmup attempt failed; retrying after backoff')
    }

    this.log(`[Warmup] probing ${model} via agy CLI for account ${account.id}...`)
    const res = await this.probeModel(account, model)
    if (res.ok) {
      this.history.record(manualKey, now)
      const fam = modelFamilyOf(model)
      if (fam !== 'unknown') this.pool.recordSuccess?.(account.id, fam)
      this.pool.recordModelSuccess?.(account.id, model)
    } else {
      if (res.status === 429) {
        const fam = modelFamilyOf(model)
        if (fam !== 'unknown') this.pool.recordFailure?.(account.id, fam, res.error || '429 Rate Limit')
      }
      this.history.record(manualFailureKey, now)
    }
    return {
      accountId: account.id,
      alias: account.alias,
      email: account.email,
      model,
      success: res.ok,
      status: res.status,
      error: res.error,
      durationMs: res.durationMs,
      ...(res.terminal ? { terminal: true } : {}),
      ...(res.validationRequired ? { validationRequired: true } : {}),
    }
  }

  private pushAudit(entry: WarmupAuditEntry): void {
    this.recentHistory.unshift(entry)
    if (this.recentHistory.length > MAX_RECENT_HISTORY) {
      this.recentHistory.length = MAX_RECENT_HISTORY
    }
  }

  /**
   * Observe an account's current quota reset timestamps so two consecutive
   * readings can detect Antigravity's sliding idle reset-time behavior.
   */
  observeAccountQuotas(account: ManagedAccount, now = Date.now()): ReadonlySet<string> {
    const identity = account.email || account.id
    const quotas = account.quotas ?? {}
    for (const [fam, q] of Object.entries(quotas)) {
      if (!q) continue
      // Anchor observation time on the quota snapshot's own `updatedAt` when
      // available so repeated scans of an unchanged snapshot never synthesize
      // false sliding-idle drift.
      const observedAt = typeof q.updatedAt === 'number' && Number.isFinite(q.updatedAt) && q.updatedAt > 0
        ? q.updatedAt
        : now
      if (q.weeklyResetTime && q.weeklyFraction !== undefined) {
        const key = `${identity}:${fam}:weekly`
        const prev = this.resetObservations.get(key)
        if (!prev || prev.observedAtMs !== observedAt || prev.resetTimeIso !== q.weeklyResetTime) {
          const curr: ResetObservation = { resetTimeIso: q.weeklyResetTime, observedAtMs: observedAt, remainingFraction: q.weeklyFraction }
          if (detectSlidingIdleReset(prev, curr)) {
            this.slidingIdleKeys.add(key)
          } else if (q.weeklyFraction < 0.999) {
            this.slidingIdleKeys.delete(key)
          }
          this.resetObservations.set(key, curr)
        }
      }
      if (q.resetTime && q.remainingFraction !== undefined) {
        const key = `${identity}:${fam}:5h`
        const prev = this.resetObservations.get(key)
        if (!prev || prev.observedAtMs !== observedAt || prev.resetTimeIso !== q.resetTime) {
          const curr: ResetObservation = { resetTimeIso: q.resetTime, observedAtMs: observedAt, remainingFraction: q.remainingFraction }
          if (detectSlidingIdleReset(prev, curr)) {
            this.slidingIdleKeys.add(key)
          } else if (q.remainingFraction < 0.999) {
            this.slidingIdleKeys.delete(key)
          }
          this.resetObservations.set(key, curr)
        }
      }
    }
    return this.slidingIdleKeys
  }

  /** Execute the planned weekly / 5h probes sequentially with a randomized gap. */
  private async runWarmupTargets(
    account: ManagedAccount,
    targets: readonly WarmupTarget[],
    now: number,
    trigger: WarmupAuditEntry['trigger'] = 'auto',
  ): Promise<WarmupResult[]> {
    const results: WarmupResult[] = []
    const identity = account.email || account.id

    for (let i = 0; i < targets.length; i++) {
      const target = targets[i]!
      const win = target.window ?? 'weekly'
      this.log(`[Warmup] ${win} CLI warmup for ${target.model} @ ${account.id} (${target.family})...`)
      const res = await this.probeModel(account, target.model)
      if (res.ok) {
        this.history.record(target.historyKey, now)
        this.slidingIdleKeys.delete(target.historyKey)
        for (const extra of target.extraHistoryKeys ?? []) {
          this.history.record(extra, now)
          this.slidingIdleKeys.delete(extra)
        }
        this.history.record(`${identity}:${target.model}:100`, now)
        this.history.delete(target.failureKey)
        this.history.deleteByPrefix(`${identity}:${target.family}:parked`)
        this.pool.recordSuccess?.(account.id, target.family)
        this.pool.recordModelSuccess?.(account.id, target.model)
      } else {
        if (isModelUnavailableError(res.error ?? '')) {
          // Retrying a retired model every 30 minutes is pure footprint: park it
          // for a day while recording the model slug so switching models unblocks immediately.
          this.history.record(`${identity}:${target.family}:parked`, now)
          this.history.record(`${identity}:${target.family}:parked:${target.model}`, now)
          this.log(`[Warmup] ${target.model} is unavailable upstream — parking ${target.family} for 24h`)
        } else {
          if (res.status === 429) {
            this.pool.recordFailure?.(account.id, target.family, res.error || '429 Rate Limit')
          }
          this.history.record(target.failureKey, now)
        }
      }
      this.pushAudit({
        timestamp: Date.now(),
        accountId: account.id,
        alias: account.alias || account.email || account.id,
        model: target.model,
        window: win,
        trigger: target.slidingIdle ? 'sliding-idle' : trigger,
        success: res.ok,
        durationMs: res.durationMs,
        ...(res.error ? { error: res.error } : {}),
      })
      results.push({
        accountId: account.id,
        alias: account.alias,
        email: account.email,
        model: target.model,
        success: res.ok,
        status: res.status,
        error: res.error,
        durationMs: res.durationMs,
        ...(res.terminal ? { terminal: true } : {}),
        ...(res.validationRequired ? { validationRequired: true } : {}),
      })
      if (res.terminal || res.validationRequired) break
      if (i < targets.length - 1) {
        await this.pause(warmupDelayMs())
      }
    }

    return results
  }

  /** Sleep hook: production timer, no-op in tests (a 7-account run would take minutes). */
  private pause(ms: number): Promise<void> {
    if (this.cliDeps.sleep !== undefined) return this.cliDeps.sleep(ms)
    return new Promise((resolve) => setTimeout(resolve, ms))
  }

  private discoveredCatalogModels(accountId: string): readonly { id: string }[] | undefined {
    const cat = this.pool.catalogForAccount?.(accountId)
    return cat?.source === 'discovered' && Array.isArray(cat.models) && cat.models.length > 0
      ? cat.models
      : undefined
  }

  isRunning(): boolean {
    return this.activeScope !== null
  }

  status(): WarmupStatusSnapshot {
    return {
      running: this.activeScope !== null,
      scope: this.activeScope,
      activeAccountIds: [...this.activeAccountIds],
      currentAccountId: this.currentAccountId,
      startedAt: this.activeStartedAt,
      completed: this.activeCompleted,
      total: this.activeTotal,
      lastRun: this.lastRun
        ? { ...this.lastRun, accounts: this.lastRun.accounts.map((a) => ({ ...a })) }
        : null,
      recentHistory: this.recentHistory.map((e) => ({ ...e })),
      accountStates: deriveWarmupAccountStates({
        accounts: this.pool.getAccounts(),
        slidingIdleKeys: this.slidingIdleKeys,
        historyEntries: this.history.entriesSnapshot(),
        outcomes: this.lastAccountOutcomes,
        catalogModelsFor: (id) => this.discoveredCatalogModels(id),
        lowQuotaCooldown: this.config().lowQuotaCooldown,
      }),
    }
  }

  async warmupAccount(
    account: ManagedAccount,
    options: {
      force?: boolean
      model?: string
      ignoreFailureBackoff?: boolean
      trigger?: WarmupAuditEntry['trigger']
      now?: number
      /** Maximum CLI probes allowed for this account (used to enforce per-target run budgets). */
      maxProbes?: number
      /** Internal flag set by `warmupAllAccounts` to bypass standalone re-entrancy guard. */
      nested?: boolean
    } = {},
  ): Promise<WarmupResult[]> {
    const now = options.now ?? Date.now()
    const trigger: WarmupAuditEntry['trigger'] = options.trigger ?? (options.force ? 'manual' : 'auto')
    if (!options.nested && this.activeScope !== null) {
      return [skippedWarmupResult(account, options.model ?? 'default', 'Warmup run already in progress')]
    }
    const trackStandalone = !options.nested
    if (trackStandalone) {
      this.activeScope = account.id
      this.activeAccountIds = [account.id]
      this.currentAccountId = account.id
      this.activeStartedAt = now
      this.activeCompleted = 0
      this.activeTotal = 1
    }
    let results: WarmupResult[] = []
    try {
      if (!account.enabled) {
        results = [skippedWarmupResult(account, options.model ?? 'default', 'Account is disabled')]
        return results
      }
      if (isAccountCriticalAuth(account)) {
        results = [skippedWarmupResult(account, options.model ?? 'default', 'Account requires authentication')]
        return results
      }
      if (!options.force && accountPollSuppressed(account, now)) {
        results = [skippedWarmupResult(account, options.model ?? 'default', 'Account quota summary unavailable')]
        return results
      }
      if (options.model) {
        const fam = modelFamilyOf(options.model)
        if (!options.force && isFamilyCooling(account, fam, now, this.config().lowQuotaCooldown)) {
          results = [skippedWarmupResult(account, options.model, `${fam} family is cooling down`)]
          return results
        }
        const single = await this.warmupExplicitModel(account, options.model, options.force === true, now)
        if (!single.skipped) {
          this.pushAudit({
            timestamp: Date.now(),
            accountId: account.id,
            alias: account.alias || account.email || account.id,
            model: single.model,
            window: 'manual',
            trigger,
            success: single.success,
            durationMs: single.durationMs,
            ...(single.error ? { error: single.error } : {}),
          })
        }
        results = [single]
        return results
      }

      this.observeAccountQuotas(account, now)
      const cfg = this.config()
      const plan = planWarmupTargets({
        account,
        force: options.force === true,
        ignoreFailureBackoff: options.ignoreFailureBackoff === true,
        configuredModels: cfg.warmupModels,
        catalogModels: this.discoveredCatalogModels(account.id),
        windows: cfg.warmupWindows ?? 'weekly',
        slidingIdleKeys: this.slidingIdleKeys,
        now,
        isCoolingDown: (key, cooldownMs) => this.history.checkCooldown(key, cooldownMs, now),
        lastRecordedAt: (key) => this.history.lastRecordedAt(key),
        hasModelSpecificPark: (id, fam) => this.history.hasPrefix(`${id}:${fam}:parked:`),
        lowQuotaCooldown: cfg.lowQuotaCooldown,
      })
      if (plan.kind === 'skip') {
        results = [skippedWarmupResult(account, plan.model, plan.reason, true)]
        return results
      }
      const cap = options.maxProbes
      const plannedTargets = cap !== undefined && cap > 0 && plan.targets.length > cap
        ? plan.targets.slice(0, cap)
        : plan.targets
      const deferredTargets = cap !== undefined && cap > 0 && plan.targets.length > cap
        ? plan.targets.slice(cap)
        : []
      results = await this.runWarmupTargets(account, plannedTargets, now, trigger)
      for (const deferred of deferredTargets) {
        results.push(skippedWarmupResult(account, deferred.model, 'Run probe budget exhausted'))
      }
      return results
    } finally {
      const outcome = summarizeAccountOutcome(results, Date.now())
      if (outcome) this.lastAccountOutcomes.set(account.id, outcome)
      if (trackStandalone) {
        this.activeCompleted = 1
        this.lastRun = summarizeWarmupRun(account.id, now, results)
        this.activeScope = null
        this.activeAccountIds = []
        this.currentAccountId = null
        this.activeStartedAt = null
        this.activeCompleted = 0
        this.activeTotal = 0
      }
    }
  }

  private willWarmAccount(
    account: ManagedAccount,
    options: { force?: boolean; ignoreFailureBackoff?: boolean; now?: number },
    now: number,
  ): boolean {
    if (!account.enabled || isAccountCriticalAuth(account)) return false
    if (!options.force && accountPollSuppressed(account, now)) return false
    const cfg = this.config()
    const plan = planWarmupTargets({
      account,
      force: options.force === true,
      ignoreFailureBackoff: options.ignoreFailureBackoff === true,
      configuredModels: cfg.warmupModels,
      catalogModels: this.discoveredCatalogModels(account.id),
      windows: cfg.warmupWindows ?? 'weekly',
      slidingIdleKeys: this.slidingIdleKeys,
      now,
      isCoolingDown: (key, cooldownMs) => this.history.checkCooldown(key, cooldownMs, now),
      lastRecordedAt: (key) => this.history.lastRecordedAt(key),
      hasModelSpecificPark: (id, fam) => this.history.hasPrefix(`${id}:${fam}:parked:`),
      lowQuotaCooldown: cfg.lowQuotaCooldown,
    })
    return plan.kind === 'targets' && plan.targets.length > 0
  }

  private refreshWarmedAccounts(accountIds: readonly string[]): Promise<void> {
    return refreshWarmedAccountsStaggered({
      accountIds,
      getAccount: (id) => this.pool.getAccount?.(id),
      refreshQuota: typeof this._quota?.refreshAccountQuota === 'function'
        ? (acc, force) => this._quota!.refreshAccountQuota(acc, force)
        : undefined,
      pause: (ms) => this.pause(ms),
    })
  }

  /**
   * Warm up all eligible accounts sequentially, halting immediately if any
   * account hits a terminal `TOS_VIOLATION` (ban-sweep circuit breaker).
   */
  async warmupAllAccounts(options: { force?: boolean; ignoreFailureBackoff?: boolean; trigger?: WarmupAuditEntry['trigger']; now?: number } = {}): Promise<WarmupResult[]> {
    if (this.activeScope !== null) return []
    const startedAt = options.now ?? Date.now()
    const initialAccounts = this.pool.getAccounts().filter((a) =>
      a.enabled && !isAccountCriticalAuth(a) && (options.force || !accountPollSuppressed(a, startedAt)),
    )
    const initialById = new Map(initialAccounts.map((a) => [a.id, a]))
    const accountIds = initialAccounts.map((a) => a.id)
    const allResults: WarmupResult[] = []

    this.activeScope = 'all'
    this.activeAccountIds = accountIds
    this.currentAccountId = null
    this.activeStartedAt = startedAt
    this.activeCompleted = 0
    this.activeTotal = accountIds.length

    try {
      // Hard ceiling on probes per run (enforced per target, not just per account). `0` disables the cap.
      const budget = Math.max(0, this.config().warmupMaxProbesPerRun ?? 0)
      let probesRan = 0
      for (let i = 0; i < accountIds.length; i++) {
        const accId = accountIds[i]!
        const accNow = options.now ?? Date.now()
        const acc = this.pool.getAccount?.(accId) ?? initialById.get(accId)
        if (!acc || !acc.enabled || isAccountCriticalAuth(acc) || (!options.force && accountPollSuppressed(acc, accNow))) {
          this.activeCompleted = i + 1
          continue
        }
        if (budget > 0 && probesRan >= budget) {
          for (const restId of accountIds.slice(i)) {
            const rest = this.pool.getAccount?.(restId) ?? initialById.get(restId)
            if (rest) allResults.push(skippedWarmupResult(rest, 'default', 'Run probe budget exhausted'))
          }
          this.activeCompleted = accountIds.length
          this.log(`[Warmup] probe budget ${budget} reached — ${accountIds.length - i} account(s) deferred to the next run`)
          break
        }
        this.currentAccountId = acc.id
        const remainingBudget = budget > 0 ? Math.max(1, budget - probesRan) : undefined
        const res = await this.warmupAccount(acc, {
          ...options,
          now: accNow,
          nested: true,
          ...(remainingBudget !== undefined ? { maxProbes: remainingBudget } : {}),
        })
        allResults.push(...res)
        probesRan += res.filter((r) => !r.skipped).length
        this.activeCompleted = i + 1
        if (res.some((r) => r.terminal === true)) {
          this.log('[agy-link] warmup: terminal TOS_VIOLATION detected — halting remaining pool warmup as sweep protection')
          break
        }
        const hasMoreBudget = budget === 0 || probesRan < budget
        if (hasMoreBudget && res.some((r) => !r.skipped)) {
          const anyFutureWillWarm = accountIds.slice(i + 1).some((nextId) => {
            const nextAcc = this.pool.getAccount?.(nextId) ?? initialById.get(nextId)
            return nextAcc !== undefined && this.willWarmAccount(nextAcc, options, options.now ?? Date.now())
          })
          if (anyFutureWillWarm) {
            await this.pause(warmupAccountGapMs())
          }
        }
      }
      return allResults
    } finally {
      this.lastRun = summarizeWarmupRun('all', startedAt, allResults)
      this.activeScope = null
      this.activeAccountIds = []
      this.currentAccountId = null
      this.activeStartedAt = null
      this.activeCompleted = 0
      this.activeTotal = 0
    }
  }

  async runScheduledWarmup(now = Date.now()): Promise<WarmupResult[]> {
    const cfg = this.config()
    if (!cfg.autoWarmup) return []
    if (this.isRunning() || this.cliDeps.isBusy?.()) return []
    const dailyTime = (cfg.warmupDailyTime ?? '').trim()
    const intervalHours = cfg.warmupIntervalHours ?? 0
    if (dailyTime !== '' || intervalHours > 0) {
      // Schedule anchors live in the durable history file, not in memory: a
      // plugin reload (or a second host sharing the state dir) used to re-fire
      // the day's warmup or treat an interval as never-run. The per-family
      // cooldowns only masked it, so every restart still cost a full scan.
      const dailyFiredKey = (dayKey: string): string => `schedule:daily:${dayKey}`
      const todayKey = localDayKey(now, cfg.warmupTimezone ?? '')
      const alreadyFiredToday = this.history.lastRecordedAt(dailyFiredKey(todayKey)) !== undefined
      const daily = dailyTime !== ''
        ? isDailyScheduleDue({
            dailyTime,
            timezone: cfg.warmupTimezone ?? '',
            now,
            lastFiredDayKey: alreadyFiredToday ? todayKey : null,
          })
        : { due: false, dayKey: '' }
      const intervalDue = isIntervalScheduleDue({
        intervalHours,
        now,
        lastRunAt: this.history.lastRecordedAt('schedule:interval') ?? null,
      })
      if (!daily.due && !intervalDue) {
        // Still observe quotas on scheduled ticks so sliding-idle detection stays current.
        for (const acc of this.pool.getAccounts()) this.observeAccountQuotas(acc, now)
        return []
      }
      const trigger: WarmupAuditEntry['trigger'] = daily.due ? 'daily' : 'interval'
      if (daily.due && daily.dayKey !== '') this.history.record(dailyFiredKey(daily.dayKey), now)
      if (intervalDue) this.history.record('schedule:interval', now)
      const res = await this.warmupAllAccounts({ force: false, trigger, now })
      const okIds = res.filter((r) => r.success && !r.skipped).map((r) => r.accountId)
      if (okIds.length > 0) await this.refreshWarmedAccounts(okIds)
      return res
    }
    const res = await this.warmupAllAccounts({ force: false, trigger: 'auto', now })
    const okIds = res.filter((r) => r.success && !r.skipped).map((r) => r.accountId)
    if (okIds.length > 0) await this.refreshWarmedAccounts(okIds)
    return res
  }
}
