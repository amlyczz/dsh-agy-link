// Model discovery cache & per-account projection (spec ADR-10).
// Pure parsing, effort folding, and slug resolution live in ../domain/models/parse.ts.
import { existsSync, readFileSync } from 'node:fs'
import { writeFileAtomicSync } from '../common/atomic-write.ts'
import type { FallbackModelDef } from '../common/types.ts'
import type { ManagedAccount } from '../common/pool-types.ts'
import { accountHasArgon, isArgonModel } from '../common/pool-types.ts'
import { isAccountCriticalAuth } from '../common/quota-bench.ts'
import { staggerJitterMs } from '../domain/quota/identity.ts'
import type { AccountPoolManager } from './pool.ts'
import {
  buildFallbackCatalog,
  foldEfforts,
  isPlaceholderModelName,
  isUnauthenticatedModelsFallback,
  parseModelsOutput,
  type Catalog,
  type CatalogEntry,
  type RawModel,
} from '../domain/models/parse.ts'
import {
  mergeAcpCatalogEntries,
  mergeDiscoveredCatalog,
  sanitizePersistedCatalog,
  upgradeCatalogPlaceholderNames,
  type CatalogDisplaySources,
} from '../domain/models/catalog-merge.ts'

export { accountHasArgon, isArgonModel }
export {
  buildFallbackCatalog,
  defaultEffortFor,
  findEntry,
  foldEfforts,
  isPlaceholderModelName,
  isUnauthenticatedModelsFallback,
  parseModelsOutput,
  resolveModelSlug,
  sanitizeCatalogEntries,
  type Catalog,
  type CatalogEntry,
  type RawModel,
} from '../domain/models/parse.ts'

/** Check whether any enabled account in the pool has confirmed access to Argon. */
export function poolHasArgon(
  pool?: AccountPoolManager | null,
  catalog?: ModelCatalog,
): boolean {
  if (!pool) return false
  const accounts = pool.getAccounts().filter((a) => a.enabled)
  return accounts.some((acc) => accountHasArgon(acc, pool, catalog?.getAccountCatalog(acc.id)))
}

export type DiscoverFn = (
  signal?: AbortSignal,
  accountId?: string,
) => Promise<{ stdout: string; stderr: string; accountId?: string }>

export interface ModelCatalogOptions {
  cacheFile?: string
  agyVersion?: () => string | null
  staggerMs?: () => number
  /** Fired with brand-new model ids added to an existing discovered catalog. */
  onNewModelsDiscovered?: (newModelIds: readonly string[]) => void
}

interface PersistedCatalogDisk {
  version: 1
  agyVersion?: string | null
  current?: Catalog
  accounts?: Record<string, Catalog>
}

export class ModelCatalog {
  private current: Catalog
  private readonly accountCatalogs = new Map<string, Catalog>()
  private readonly refreshingByKey = new Map<string, Promise<void>>()
  private static readonly FALLBACK_RETRY_MS = 60_000
  private lastAttemptAt = 0
  private readonly accountAttemptAt = new Map<string, number>()
  private persistedAgyVersion: string | null = null

  constructor(
    private readonly discover: DiscoverFn,
    private readonly fallbackDefs: readonly FallbackModelDef[],
    private readonly ttlMs: number,
    private readonly onUpdate?: () => void,
    private readonly options: ModelCatalogOptions = {},
  ) {
    this.current = {
      source: 'fallback',
      models: buildFallbackCatalog(fallbackDefs),
      discoveredAt: 0,
    }
    this.hydrateFromDisk()
  }

  private setCurrentCatalog(next: Catalog): void {
    this.current = next
  }

  private setCatalogError(accountId: string | undefined, msg: string): void {
    if (accountId) {
      const cat = this.accountCatalogs.get(accountId)
      if (cat) cat.lastError = msg
    } else {
      this.setCurrentCatalog({ ...this.current, lastError: msg })
    }
  }

  private displaySources(): CatalogDisplaySources {
    return {
      accountCatalogs: [...this.accountCatalogs.values()],
      current: this.current,
      fallbackDefs: this.fallbackDefs,
    }
  }

  private hydrateFromDisk(): void {
    const file = this.options.cacheFile
    if (!file || !existsSync(file)) return
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as PersistedCatalogDisk
      if (!parsed || parsed.version !== 1) return
      const liveVer = this.options.agyVersion?.() ?? null
      if (liveVer && parsed.agyVersion && parsed.agyVersion !== liveVer) return
      this.persistedAgyVersion = parsed.agyVersion ?? null
      let repaired = false
      const cur = sanitizePersistedCatalog(parsed.current)
      if (cur) {
        this.setCurrentCatalog(cur.catalog)
        if (cur.repaired) repaired = true
      }
      if (parsed.accounts && typeof parsed.accounts === 'object') {
        for (const [accId, rawCat] of Object.entries(parsed.accounts)) {
          const valid = sanitizePersistedCatalog(rawCat)
          if (valid) {
            this.accountCatalogs.set(accId, valid.catalog)
            if (valid.repaired) repaired = true
          }
        }
      }
      if (this.current.source === 'discovered') {
        const upgraded = upgradeCatalogPlaceholderNames(this.current.models, this.displaySources())
        if (upgraded.changed) {
          this.setCurrentCatalog({ ...this.current, models: upgraded.models })
          repaired = true
        }
      }
      for (const [accId, cat] of this.accountCatalogs.entries()) {
        const upgraded = upgradeCatalogPlaceholderNames(cat.models, this.displaySources())
        if (upgraded.changed) {
          this.accountCatalogs.set(accId, { ...cat, models: upgraded.models })
          repaired = true
        }
      }
      if (repaired) {
        this.persistToDisk()
      }
    } catch {
      // ignore corrupt cache file
    }
  }

  private persistToDisk(): void {
    const file = this.options.cacheFile
    if (!file) return
    try {
      const accounts: Record<string, Catalog> = {}
      for (const [accId, cat] of this.accountCatalogs.entries()) {
        if (cat.source === 'discovered' && cat.models.length > 0) {
          accounts[accId] = cat
        }
      }
      const liveVer = this.options.agyVersion?.() ?? this.persistedAgyVersion
      this.persistedAgyVersion = liveVer
      const doc: PersistedCatalogDisk = {
        version: 1,
        agyVersion: liveVer,
        ...(this.current.source === 'discovered' ? { current: this.current } : {}),
        accounts,
      }
      writeFileAtomicSync(file, JSON.stringify(doc, null, 2), 0o600)
    } catch {
      // best-effort disk cache
    }
  }

  /** Invalidate cached entries if `agy --version` reveals a binary upgrade after boot. */
  syncAgyVersion(liveVersion: string | null): void {
    if (!liveVersion) return
    if (this.persistedAgyVersion && this.persistedAgyVersion !== liveVersion) {
      this.accountCatalogs.clear()
      this.setCurrentCatalog({
        source: 'fallback',
        models: buildFallbackCatalog(this.fallbackDefs),
        discoveredAt: 0,
      })
      this.persistedAgyVersion = liveVersion
      this.persistToDisk()
      return
    }
    if (this.persistedAgyVersion !== liveVersion) {
      this.persistedAgyVersion = liveVersion
      if (this.current.source === 'discovered' || this.accountCatalogs.size > 0) {
        this.persistToDisk()
      }
    }
  }

  getAllKnownModels(accounts: readonly ManagedAccount[] = []): readonly CatalogEntry[] {
    const list: CatalogEntry[] = []
    const indexById = new Map<string, number>()
    const addEntries = (entries: readonly CatalogEntry[]) => {
      for (const m of entries) {
        if (!m || !m.id) continue
        const idx = indexById.get(m.id)
        if (idx === undefined) {
          indexById.set(m.id, list.length)
          list.push(m)
        } else {
          const existing = list[idx]!
          if (isPlaceholderModelName(existing.id, existing.name) && !isPlaceholderModelName(m.id, m.name)) {
            list[idx] = { ...existing, name: m.name }
          }
        }
      }
    }
    if (this.current.source === 'discovered') {
      addEntries(this.current.models)
    }
    for (const acc of accounts) {
      if (!acc.enabled) continue
      const cat = this.accountCatalogs.get(acc.id)
      if (cat && cat.source === 'discovered') {
        addEntries(cat.models)
      }
    }
    if (list.length === 0) {
      addEntries(buildFallbackCatalog(this.fallbackDefs))
    }
    return list
  }

  getUnion(accounts: readonly ManagedAccount[] = [], pool?: AccountPoolManager | null): readonly CatalogEntry[] {
    if (accounts.length === 0 && !pool) {
      return this.current.models
    }
    const all = this.getAllKnownModels(accounts)
    const hasAnyArgon = pool ? poolHasArgon(pool, this) : accounts.some((a) => accountHasArgon(a, pool, this.getAccountCatalog(a.id)))
    return all.filter((entry) => !(isArgonModel(entry.id) && !hasAnyArgon))
  }

  getModelsForAccount(acc: ManagedAccount, pool?: AccountPoolManager | null): readonly CatalogEntry[] {
    const accountCat = this.accountCatalogs.get(acc.id)
    if (accountCat && accountCat.source === 'discovered' && accountCat.models.length > 0) {
      return accountCat.models
    }

    // Never pass shared `this.current` to `accountHasArgon` here — a Free
    // account must not inherit Pro/Ultra's shared catalog Argon access.
    const hasArgon = accountHasArgon(acc, pool, this.getAccountCatalog(acc.id))
    if (this.current.source === 'discovered' && this.current.models.length > 0) {
      const filtered = this.current.models.filter((m) => !(isArgonModel(m.id) && !hasArgon))
      if (hasArgon && !filtered.some((m) => isArgonModel(m.id))) {
        const argonCandidates = [
          ...[...this.accountCatalogs.values()]
            .filter((c) => c.source === 'discovered')
            .flatMap((c) => c.models),
          ...buildFallbackCatalog(this.fallbackDefs),
        ].filter((m) => isArgonModel(m.id))
        const seen = new Set(filtered.map((m) => m.id))
        const extra: CatalogEntry[] = []
        for (const m of argonCandidates) {
          if (!seen.has(m.id)) {
            seen.add(m.id)
            extra.push(m)
          }
        }
        if (extra.length > 0) return [...extra, ...filtered]
      }
      return filtered
    }

    return buildFallbackCatalog(this.fallbackDefs).filter((m) => !(isArgonModel(m.id) && !hasArgon))
  }

  get(accountId?: string): Catalog {
    if (accountId && this.accountCatalogs.has(accountId)) {
      return this.accountCatalogs.get(accountId)!
    }
    return this.current
  }

  /** Return ONLY this account's own discovered catalog (never `this.current`). */
  getAccountCatalog(accountId?: string): Catalog | undefined {
    return accountId ? this.accountCatalogs.get(accountId) : undefined
  }

  hasAccountCatalog(accountId: string): boolean {
    return this.accountCatalogs.has(accountId)
  }

  /** Drop one account's cached catalog (e.g. on plan-tier downgrade) and persist the removal. */
  invalidateAccount(accountId: string): boolean {
    if (!accountId) return false
    const hadCatalog = this.accountCatalogs.delete(accountId)
    this.accountAttemptAt.delete(accountId)
    if (hadCatalog) this.persistToDisk()
    return hadCatalog
  }

  advertisedEfforts(modelId: string): readonly string[] {
    const out = new Set<string>()
    for (const cat of [this.current, ...this.accountCatalogs.values()]) {
      if (cat.source !== 'discovered') continue
      for (const m of cat.models) {
        if (m.id !== modelId || !Array.isArray(m.efforts)) continue
        for (const e of m.efforts) if (typeof e === 'string' && e !== '') out.add(e)
      }
    }
    return [...out]
  }

  /** Feed live models advertised by ACP `session/new` / `session/resume` into the catalog. */
  ingestAcpModels(models: readonly (string | RawModel)[], accountId?: string): void {
    const raw: RawModel[] = []
    for (const item of models) {
      if (typeof item === 'string') {
        const slug = item.trim()
        if (slug !== '') raw.push({ slug, label: slug })
      } else if (item && typeof item.slug === 'string') {
        const slug = item.slug.trim()
        if (slug === '') continue
        const label = typeof item.label === 'string' && item.label.trim() !== '' ? item.label.trim() : slug
        raw.push({ slug, label })
      }
    }
    if (raw.length === 0) return
    const folded = foldEfforts(raw)
    if (folded.length === 0) return
    const target = accountId ? this.accountCatalogs.get(accountId) : this.current
    const sources = this.displaySources()
    const merged = mergeAcpCatalogEntries({ target, folded, sources, now: Date.now() })
    let currentUpgraded = false
    if (accountId && this.current.source === 'discovered') {
      const upgraded = upgradeCatalogPlaceholderNames(this.current.models, {
        ...sources,
        preferred: merged.nextCatalog?.models,
      })
      if (upgraded.changed) {
        this.setCurrentCatalog({ ...this.current, models: upgraded.models })
        currentUpgraded = true
      }
    }
    if (!merged.changed && !currentUpgraded) return
    const newlyAddedIds = target?.source === 'discovered' && merged.nextCatalog
      ? merged.nextCatalog.models
        .map((m) => m.id)
        .filter((id) => !target.models.some((prevEntry) => prevEntry.id === id))
      : []
    if (merged.nextCatalog) {
      if (accountId) {
        this.accountCatalogs.set(accountId, merged.nextCatalog)
        if (this.current.source !== 'discovered') this.setCurrentCatalog(merged.nextCatalog)
      } else {
        this.setCurrentCatalog(merged.nextCatalog)
      }
    }
    this.persistToDisk()
    if (newlyAddedIds.length > 0) this.options.onNewModelsDiscovered?.(newlyAddedIds)
    this.onUpdate?.()
  }

  private runSingleFlightRefresh(accountId?: string, announce = true): Promise<void> {
    const key = accountId ?? '__default__'
    const inFlight = this.refreshingByKey.get(key)
    if (inFlight) return inFlight
    const job = this.refresh(accountId, announce).finally(() => {
      if (this.refreshingByKey.get(key) === job) {
        this.refreshingByKey.delete(key)
      }
    })
    this.refreshingByKey.set(key, job)
    return job
  }

  async refreshIfNeeded(accountId?: string): Promise<void> {
    const key = accountId ?? '__default__'
    const inFlight = this.refreshingByKey.get(key)
    if (inFlight) return inFlight
    const now = Date.now()
    const accountCat = accountId ? this.accountCatalogs.get(accountId) : undefined
    if (!accountId || accountCat) {
      const targetCat = accountCat ?? this.current
      const age = now - targetCat.discoveredAt
      if (targetCat.source === 'discovered' && age < this.ttlMs) return
      const last = accountId ? (this.accountAttemptAt.get(accountId) ?? 0) : this.lastAttemptAt
      if ((targetCat.source === 'fallback' || targetCat.discoveredAt === 0) && now - last < ModelCatalog.FALLBACK_RETRY_MS) return
      if (accountId) this.accountAttemptAt.set(accountId, now)
      else this.lastAttemptAt = now
    } else {
      const last = this.accountAttemptAt.get(accountId) ?? 0
      if (now - last < ModelCatalog.FALLBACK_RETRY_MS) return
      this.accountAttemptAt.set(accountId, now)
    }
    if (!accountId) this.lastAttemptAt = now
    return this.runSingleFlightRefresh(accountId, true)
  }

  async ensureAccountCatalog(accountId: string): Promise<Catalog> {
    if (!accountId || this.accountCatalogs.has(accountId)) return this.get(accountId)
    await this.refreshIfNeeded(accountId)
    return this.get(accountId)
  }

  async forceRefresh(accountId?: string): Promise<Catalog> {
    await this.runSingleFlightRefresh(accountId, true)
    return this.get(accountId)
  }

  async forceRefreshAndNotify(accountId?: string): Promise<Catalog> {
    const hadCatalog = accountId ? this.hasAccountCatalog(accountId) : true
    await this.runSingleFlightRefresh(accountId, false)
    const hasCatalog = accountId ? this.hasAccountCatalog(accountId) : true
    if (hadCatalog || hasCatalog) this.onUpdate?.()
    return this.get(accountId)
  }

  async warmAccounts(accounts: readonly ManagedAccount[]): Promise<void> {
    const now = Date.now()
    const due = accounts.filter((acc) => {
      if (!acc.enabled || isAccountCriticalAuth(acc)) return false
      const cached = this.accountCatalogs.get(acc.id)
      return !(cached && cached.source === 'discovered' && now - cached.discoveredAt < this.ttlMs)
    })
    for (let i = 0; i < due.length; i++) {
      await this.runSingleFlightRefresh(due[i]!.id, false).catch(() => undefined)
      if (i < due.length - 1) {
        const delay = this.options.staggerMs?.() ?? (process.env.NODE_TEST_CONTEXT !== undefined ? 0 : staggerJitterMs())
        if (delay > 0) await new Promise((r) => setTimeout(r, delay))
      }
    }
  }

  private async refresh(accountId?: string, announce = true): Promise<void> {
    try {
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), 30_000)
      try {
        const { stdout, stderr, accountId: probedAccountId } = await this.discover(ac.signal, accountId)
        if (isUnauthenticatedModelsFallback(stdout, stderr)) {
          this.setCatalogError(accountId, 'agy models returned unauthenticated fallback output')
          return
        }
        const raw = parseModelsOutput(stdout)
        if (raw.length > 0) {
          const newModels = foldEfforts(raw)
          const prev = accountId ? (this.accountCatalogs.get(accountId) ?? { source: 'fallback' as const, models: [], discoveredAt: 0 }) : this.current
          const merged = mergeDiscoveredCatalog({
            accountId,
            prev,
            current: this.current,
            newModels,
            sources: this.displaySources(),
            now: Date.now(),
          })
          if (accountId) {
            this.accountCatalogs.set(accountId, merged.newCatalog)
          } else if (probedAccountId) {
            this.accountCatalogs.set(probedAccountId, merged.newCatalog)
          }
          if (merged.nextCurrent) {
            this.setCurrentCatalog(merged.nextCurrent)
          }
          const newlyAddedIds = prev.source === 'discovered'
            ? merged.newCatalog.models
              .map((m) => m.id)
              .filter((id) => !prev.models.some((prevEntry) => prevEntry.id === id))
            : []
          this.persistToDisk()
          if (newlyAddedIds.length > 0) this.options.onNewModelsDiscovered?.(newlyAddedIds)
          if (merged.changed && announce) {
            this.onUpdate?.()
          }
          return
        }
        this.setCatalogError(accountId, 'agy models returned no entries')
      } finally {
        clearTimeout(timer)
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err)
      this.setCatalogError(accountId, errMsg)
    }
  }
}
