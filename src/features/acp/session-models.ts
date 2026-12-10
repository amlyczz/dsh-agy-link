// Extract the model ids a `session/new|resume|load` response advertises.
//
// agy replies with `models.availableModels` (objects carrying `modelId`,
// occasionally bare strings). An id that already embeds the effort
// (`gemini-4-hydrogen-xhigh`) lets one atomic `session/set_model` replace the
// model→thought_level double switch (issue #167).
export interface AcpAdvertisedModel {
  slug: string
  label: string
}

export function collectAdvertisedModels(result: Record<string, unknown>): AcpAdvertisedModel[] {
  const models = result.models
  if (models === null || typeof models !== 'object') return []
  const avail = (models as Record<string, unknown>).availableModels
  if (!Array.isArray(avail)) return []
  const out: AcpAdvertisedModel[] = []
  const indexBySlug = new Map<string, number>()
  for (const entry of avail) {
    let rawSlug: unknown
    let rawLabel: unknown
    if (typeof entry === 'string') {
      rawSlug = entry
    } else if (entry !== null && typeof entry === 'object') {
      const o = entry as Record<string, unknown>
      rawSlug = o.modelId ?? o.id
      rawLabel = o.name ?? o.displayName ?? o.display_name ?? o.label ?? o.title
    }
    const slug = typeof rawSlug === 'string' ? rawSlug.trim() : ''
    if (slug === '') continue
    const label = typeof rawLabel === 'string' && rawLabel.trim() !== '' ? rawLabel.trim() : slug
    const idx = indexBySlug.get(slug)
    if (idx === undefined) {
      indexBySlug.set(slug, out.length)
      out.push({ slug, label })
    } else if (out[idx]!.label === slug && label !== slug) {
      out[idx] = { slug, label }
    }
  }
  return out
}

export function collectAdvertisedModelIds(result: Record<string, unknown>): Set<string> {
  return new Set(collectAdvertisedModels(result).map((m) => m.slug))
}

export function extractCurrentModelId(result: Record<string, unknown>): string | undefined {
  const models = result.models
  if (models === null || typeof models !== 'object') return undefined
  const id = (models as Record<string, unknown>).currentModelId
  return typeof id === 'string' && id.trim() !== '' ? id.trim() : undefined
}

/**
 * Seed applied model/effort state from `models.currentModelId` returned by
 * `session/new|resume|load` so `applyAcpSessionConfig` skips redundant RPCs.
 */
export function prefillSessionConfigFromCurrentModel(
  currentModelId: string | undefined,
  advertised: ReadonlySet<string> | undefined,
  requestedModel: string,
  requestedEffort: string,
): { mode: string; model: string; effort: string } | undefined {
  if (!currentModelId || requestedModel === '') return undefined
  const atomicId = requestedEffort !== '' && !requestedModel.endsWith('-' + requestedEffort)
    ? `${requestedModel}-${requestedEffort}`
    : requestedModel
  if (currentModelId === atomicId) {
    return { mode: '', model: requestedModel, effort: requestedEffort }
  }
  if (currentModelId === requestedModel && (requestedEffort === '' || !advertised?.has(atomicId))) {
    return { mode: '', model: requestedModel, effort: '' }
  }
  return undefined
}
