// Extract the model ids a `session/new|resume|load` response advertises.
//
// agy replies with `models.availableModels` (objects carrying `modelId`,
// occasionally bare strings). An id that already embeds the effort
// (`gemini-4-hydrogen-xhigh`) lets one atomic `session/set_model` replace the
// model→thought_level double switch (issue #167).
export function collectAdvertisedModelIds(result: Record<string, unknown>): Set<string> {
  const ids = new Set<string>()
  const models = result.models
  if (models === null || typeof models !== 'object') return ids
  const avail = (models as Record<string, unknown>).availableModels
  if (!Array.isArray(avail)) return ids
  for (const entry of avail) {
    if (typeof entry === 'string' && entry !== '') {
      ids.add(entry)
      continue
    }
    if (entry === null || typeof entry !== 'object') continue
    const id = (entry as Record<string, unknown>).modelId
    if (typeof id === 'string' && id !== '') ids.add(id)
  }
  return ids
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
