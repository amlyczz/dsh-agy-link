// Pure catalog state-merging and display-name authority resolution (spec ADR-10).
//
// Authority order for a model's human-readable label:
//   preferred (live discovery) -> discovered per-account catalogs -> discovered global catalog -> fallbackDefs -> raw id.
// Extracted from ModelCatalog (host/models.ts) so every multi-writer race
// (ACP pre-announce vs `agy models` vs disk hydration) is table-tested as a
// pure function and `ModelCatalog` writes `this.current` through one chokepoint.
import type { FallbackModelDef } from '../../common/types.ts'
import type { ManagedAccount } from '../../common/pool-types.ts'
import { normalizeEfforts } from '../../common/reasoning.ts'
import {
  isPlaceholderModelName,
  sameCatalogEntry,
  sanitizeCatalogEntries,
  type Catalog,
  type CatalogEntry,
} from './parse.ts'

export interface CatalogDisplaySources {
  preferred?: readonly CatalogEntry[]
  accountCatalogs?: readonly Catalog[]
  current?: Catalog
  fallbackDefs?: readonly FallbackModelDef[]
}

function findReadableName(entries: readonly CatalogEntry[] | undefined, id: string): string | null {
  if (!entries) return null
  for (const e of entries) {
    if (e.id === id && !isPlaceholderModelName(id, e.name)) return e.name.trim()
  }
  return null
}

/** Resolve the highest-authority readable display name for `id`. */
export function resolveCatalogDisplayName(
  id: string,
  candidate: string,
  sources: CatalogDisplaySources = {},
): string {
  const trimmed = typeof candidate === 'string' ? candidate.trim() : ''
  if (!isPlaceholderModelName(id, trimmed)) return trimmed

  const fromPreferred = findReadableName(sources.preferred, id)
  if (fromPreferred) return fromPreferred

  if (sources.accountCatalogs) {
    for (const cat of sources.accountCatalogs) {
      if (cat.source !== 'discovered') continue
      const found = findReadableName(cat.models, id)
      if (found) return found
    }
  }

  if (sources.current?.source === 'discovered') {
    const fromCurrent = findReadableName(sources.current.models, id)
    if (fromCurrent) return fromCurrent
  }

  if (sources.fallbackDefs) {
    for (const def of sources.fallbackDefs) {
      if (def.id === id && !isPlaceholderModelName(id, def.name)) return def.name.trim()
    }
  }

  return id
}

/** Upgrade placeholder names in `target` whenever authoritative sources have a real label. */
export function upgradeCatalogPlaceholderNames(
  target: readonly CatalogEntry[],
  sources: CatalogDisplaySources = {},
): { models: CatalogEntry[]; changed: boolean } {
  let changed = false
  const models = target.map((entry) => {
    if (!isPlaceholderModelName(entry.id, entry.name)) return entry
    const next = resolveCatalogDisplayName(entry.id, entry.name, sources)
    if (next === entry.name) return entry
    changed = true
    return { ...entry, name: next }
  })
  return { models, changed }
}

/** Sanitize a persisted catalog loaded from disk, flagging whether legacy placeholders were repaired. */
export function sanitizePersistedCatalog(
  cat: Catalog | undefined,
): { catalog: Catalog; repaired: boolean } | null {
  if (!cat || cat.source !== 'discovered' || !Array.isArray(cat.models)) return null
  const rawEntries = sanitizeCatalogEntries(cat.models).entries
  if (rawEntries.length === 0) return null
  const entries: CatalogEntry[] = rawEntries.map((e) => ({
    id: e.id,
    name: e.name,
    efforts: e.efforts.length === 0 ? null : e.efforts,
  }))
  const repaired =
    rawEntries.length !== cat.models.length ||
    entries.some((e, i) => cat.models[i]?.name !== e.name || cat.models[i]?.id !== e.id)
  return {
    catalog: {
      source: 'discovered',
      models: entries,
      discoveredAt: typeof cat.discoveredAt === 'number' && Number.isFinite(cat.discoveredAt) ? cat.discoveredAt : 0,
    },
    repaired,
  }
}

/** Merge ACP-advertised models into an existing target catalog without letting slugs overwrite readable names. */
export function mergeAcpCatalogEntries(opts: {
  target: Catalog | undefined
  folded: readonly CatalogEntry[]
  sources: CatalogDisplaySources
  now: number
}): { nextCatalog: Catalog | null; changed: boolean } {
  const existing = opts.target?.source === 'discovered' ? opts.target.models : []
  const byId = new Map(existing.map((e) => [e.id, e]))
  let changed = false
  const nextModels = [...existing]
  const resolveSources: CatalogDisplaySources = { ...opts.sources, preferred: existing }

  for (const entry of opts.folded) {
    const resolvedName = resolveCatalogDisplayName(entry.id, entry.name, resolveSources)
    const prev = byId.get(entry.id)
    if (!prev) {
      const added: CatalogEntry = { ...entry, name: resolvedName }
      byId.set(entry.id, added)
      nextModels.push(added)
      changed = true
      continue
    }
    const nextName = isPlaceholderModelName(prev.id, prev.name) && !isPlaceholderModelName(entry.id, resolvedName)
      ? resolvedName
      : prev.name
    const union = entry.efforts && entry.efforts.length > 0
      ? normalizeEfforts([...(prev.efforts ?? []), ...entry.efforts])
      : prev.efforts
    const effortsChanged = Boolean(
      entry.efforts && entry.efforts.length > 0 && union && (!prev.efforts || union.length > prev.efforts.length),
    )
    if (nextName !== prev.name || effortsChanged) {
      const idx = nextModels.findIndex((m) => m.id === entry.id)
      const merged: CatalogEntry = { ...prev, name: nextName, efforts: effortsChanged ? union : prev.efforts }
      byId.set(entry.id, merged)
      if (idx >= 0) nextModels[idx] = merged
      changed = true
    }
  }

  if (!changed) return { nextCatalog: null, changed: false }
  const hasUnresolvedPlaceholder = nextModels.some((m) => isPlaceholderModelName(m.id, m.name))
  const discoveredAt = opts.target?.source === 'discovered' && opts.target.discoveredAt > 0
    ? opts.target.discoveredAt
    : (hasUnresolvedPlaceholder ? 0 : opts.now)
  return {
    nextCatalog: { source: 'discovered', models: nextModels, discoveredAt },
    changed: true,
  }
}

/** Compare and merge a freshly discovered `agy models` catalog into per-account / global state. */
export function mergeDiscoveredCatalog(opts: {
  accountId?: string
  prev: Catalog
  current: Catalog
  newModels: readonly CatalogEntry[]
  sources: CatalogDisplaySources
  now: number
}): {
  newCatalog: Catalog
  nextCurrent?: Catalog
  changed: boolean
} {
  const newCatalog: Catalog = {
    source: 'discovered',
    models: opts.newModels,
    discoveredAt: opts.now,
  }
  let changed =
    opts.prev.source !== 'discovered' ||
    opts.prev.models.length !== opts.newModels.length ||
    opts.prev.models.some((m, i) => !sameCatalogEntry(m, opts.newModels[i]))

  if (!opts.accountId) {
    return { newCatalog, nextCurrent: newCatalog, changed }
  }

  if (opts.current.source !== 'discovered') {
    return { newCatalog, nextCurrent: newCatalog, changed }
  }

  const upgraded = upgradeCatalogPlaceholderNames(opts.current.models, {
    ...opts.sources,
    preferred: opts.newModels,
  })
  if (upgraded.changed) {
    return {
      newCatalog,
      nextCurrent: { ...opts.current, models: upgraded.models },
      changed: true,
    }
  }
  return { newCatalog, changed }
}

const PRO_ONLY_CATALOG_MODEL_RE = /(?:^|[-/])(?:gemini-4-(?:neon|carbon|argon)|gemini-pro-orchestrator(?:-neon|-argon)?$)|^claude-/i

/** True when a cached per-account catalog still lists Pro-only/retired Argon models on a starter/Hydrogen-only account. */
export function isStaleAccountCatalog(
  acc: Pick<ManagedAccount, 'planTier' | 'quotas'>,
  catalog?: { source?: string; models?: readonly { id: string }[] } | null,
): boolean {
  if (!catalog || catalog.source !== 'discovered' || !Array.isArray(catalog.models) || catalog.models.length === 0) {
    return false
  }
  if (!catalog.models.some((m) => PRO_ONLY_CATALOG_MODEL_RE.test(m.id.trim().toLowerCase()))) return false
  if (acc.planTier === 'free' || acc.planTier === 'plus') return true
  const desc = acc.quotas?.google?.description
  return (
    typeof desc === 'string' &&
    /gemini\s*4|hydrogen|helium/i.test(desc) &&
    !/(?:neon|carbon|argon|orchestrator)/i.test(desc) &&
    acc.quotas?.anthropic === undefined
  )
}
