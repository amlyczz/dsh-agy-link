import { DEFAULT_FALLBACK_MODELS } from './model-lineup.ts'
import { splitEffortSuffix } from './reasoning.ts'

export interface OrchestratorRoleConfig {
  orchestratorPlannerModel?: string
  orchestratorPlannerEffort?: string
  orchestratorExecutorModel?: string
  orchestratorExecutorEffort?: string
}

export interface OrchestratorSettingsPayload {
  planner?: string
  executor?: string
}

/** The two Orchestrator seats agy can route work to. */
export type OrchestratorRole = 'planner' | 'executor'

/**
 * Model ids agy accepts for each Orchestrator seat (ordered by default priority).
 *
 * Source of truth: live `antigravity.google/docs/models.md` + `agy 1.6.1`
 * embedded `orchestrator-model-roles` feature flag (verified 2026-12-19):
 *   planner:  gemini-4-neon (default), gemini-4-carbon, gemini-4-argon, claude-opus-5-5
 *   executor: gemini-4-hydrogen (default), gemini-helium, gemini-4-neon, claude-sonnet-5-5
 *
 * Newly discovered non-legacy models are also allowed so future releases are
 * not silently hidden before a plugin update; known cross-role separations and
 * legacy/non-chat models remain filtered out.
 */
export const ORCHESTRATOR_ROLE_MODELS: Readonly<Record<OrchestratorRole, readonly string[]>> = {
  planner: ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon', 'claude-opus-5-5'],
  executor: ['gemini-4-hydrogen', 'gemini-helium', 'gemini-4-neon', 'claude-sonnet-5-5'],
}

const NON_ORCHESTRATOR_MODEL_RE =
  /^(?:gemini-[23](?:\.\d+)?-|gemini-nano-banana|gpt-oss-|claude-(?:sonnet|opus|haiku)-4(?:[.-]|$)|tab_)|-(?:image|sonar)$/

/** Base id of a role-model slug: drops `agy/`, a trailing `@default` and the effort suffix. */
export function normalizeOrchestratorRoleModelId(modelId: string): string {
  const normalized = modelId.trim().toLowerCase().replace(/^agy\//, '').replace(/@default$/, '')
  if (normalized === '') return ''
  return splitEffortSuffix(normalized).base
}

/** Whether `modelId` (with or without an effort suffix) is allowed in `role`'s seat. */
export function isOrchestratorRoleModel(role: OrchestratorRole, modelId: string | undefined): boolean {
  if (typeof modelId !== 'string') return false
  const base = normalizeOrchestratorRoleModelId(modelId)
  if (base === '' || isOrchestratorModel(base)) return false
  if (ORCHESTRATOR_ROLE_MODELS[role].includes(base)) return true
  const otherRole: OrchestratorRole = role === 'planner' ? 'executor' : 'planner'
  if (ORCHESTRATOR_ROLE_MODELS[otherRole].includes(base)) return false
  if (NON_ORCHESTRATOR_MODEL_RE.test(base)) return false
  return true
}

/**
 * agy 1.6.1+ default thinking effort for an Orchestrator seat: `high` when
 * offered, otherwise the model's highest level (or `undefined` when fixed).
 */
export function defaultOrchestratorEffortFor(
  efforts: readonly string[] | null | undefined,
): string | undefined {
  if (!efforts || efforts.length === 0) return undefined
  const clean: string[] = []
  for (const raw of efforts) {
    if (typeof raw !== 'string') continue
    const e = raw.trim().toLowerCase()
    if (e !== '' && !clean.includes(e)) clean.push(e)
  }
  if (clean.length === 0) return undefined
  return clean.includes('high') ? 'high' : clean[clean.length - 1]
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether `modelId` selects an Antigravity Orchestrator role model. */
export function isOrchestratorModel(modelId?: string): boolean {
  if (typeof modelId !== 'string') return false
  const normalized = modelId.trim().toLowerCase().replace(/^agy\//, '')
  return normalized.startsWith('gemini-pro-orchestrator')
}

/**
 * Format an agy tiered model slug for an Orchestrator planner/executor slot
 * (`<base>-<effort>` when effort-capable, or `<model>` for model/agy default).
 * Returns `undefined` when the role model itself is left empty (`Auto`).
 */
export function resolveOrchestratorRoleSlug(
  model: string | undefined,
  effort: string | undefined,
  supportedEfforts?: readonly string[] | null,
): string | undefined {
  const trimmedModel = (model ?? '').trim()
  if (trimmedModel === '') return undefined

  const cleanEffort = (effort ?? '').trim().toLowerCase()
  const knownEfforts =
    supportedEfforts === undefined || supportedEfforts === null
      ? undefined
      : supportedEfforts.map((e) => e.trim().toLowerCase()).filter(Boolean)

  if (cleanEffort === '') return trimmedModel

  // Models with an explicit empty effort list (e.g. `gpt-oss-120b-medium`) do
  // not accept an extra `-effort` suffix.
  if (supportedEfforts !== undefined) {
    if (!knownEfforts || knownEfforts.length === 0) return trimmedModel
    if (!knownEfforts.includes(cleanEffort)) return trimmedModel
    const split = splitEffortSuffix(trimmedModel)
    const base =
      split.effort !== undefined && knownEfforts.includes(split.effort)
        ? split.base
        : trimmedModel
    return `${base}-${cleanEffort}`
  }

  // Fallback when no catalog entry is available: preserve `gpt-oss-120b-medium`
  // whose `-medium` belongs to the canonical id rather than a selectable tier.
  if (trimmedModel.toLowerCase() === 'gpt-oss-120b-medium') return trimmedModel
  const split = splitEffortSuffix(trimmedModel)
  const base = split.effort !== undefined ? split.base : trimmedModel
  return `${base}-${cleanEffort}`
}

function defaultEffortsForModel(modelId: string): readonly string[] | undefined {
  const clean = modelId.trim().toLowerCase().replace(/^agy\//, '')
  if (clean === '') return undefined
  const direct = DEFAULT_FALLBACK_MODELS.find((m) => m.id.toLowerCase() === clean)
  if (direct) return direct.efforts ?? []
  const split = splitEffortSuffix(clean)
  if (split.effort !== undefined) {
    const byBase = DEFAULT_FALLBACK_MODELS.find((m) => m.id.toLowerCase() === split.base)
    if (byBase) return byBase.efforts ?? []
  }
  return undefined
}

/** Build the `--settings.orchestrator` payload from configured planner/executor pairs. */
export function buildOrchestratorSettingsObject(
  cfg: OrchestratorRoleConfig,
  effortsForModel: (modelId: string) => readonly string[] | null | undefined = defaultEffortsForModel,
): OrchestratorSettingsPayload | undefined {
  const plannerModel = cfg.orchestratorPlannerModel ?? ''
  const executorModel = cfg.orchestratorExecutorModel ?? ''
  const planner = resolveOrchestratorRoleSlug(
    plannerModel,
    cfg.orchestratorPlannerEffort,
    effortsForModel(plannerModel),
  )
  const executor = resolveOrchestratorRoleSlug(
    executorModel,
    cfg.orchestratorExecutorEffort,
    effortsForModel(executorModel),
  )
  if (planner === undefined && executor === undefined) return undefined
  return {
    ...(planner !== undefined ? { planner } : {}),
    ...(executor !== undefined ? { executor } : {}),
  }
}

function parseSettingsObject(
  raw: string,
  readFile?: (filePath: string) => string,
): Record<string, unknown> | undefined {
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  let jsonText = trimmed
  if (!trimmed.startsWith('{')) {
    if (!readFile) return undefined
    try {
      jsonText = readFile(trimmed)
    } catch {
      return undefined
    }
  }
  try {
    const parsed = JSON.parse(jsonText)
    return isPlainObject(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * Merge a shallow settings patch (e.g. `{ orchestrator, useG1Credits }`) into
 * an existing `agySettings` JSON object or file without clobbering unrelated keys.
 */
export function mergeAgySettingsPatch(
  baseSettings: string | undefined,
  patch: Record<string, unknown> | undefined,
  readFile?: (filePath: string) => string,
): string | undefined {
  const trimmedBase = baseSettings?.trim() ?? ''
  const entries = patch ? Object.entries(patch).filter(([, v]) => v !== undefined) : []
  if (entries.length === 0) return trimmedBase !== '' ? trimmedBase : undefined
  const baseObj = trimmedBase === '' ? undefined : parseSettingsObject(trimmedBase, readFile)
  const merged: Record<string, unknown> = baseObj ? { ...baseObj } : {}
  for (const [k, v] of entries) {
    if (k === 'orchestrator' && isPlainObject(v) && isPlainObject(merged.orchestrator)) {
      merged.orchestrator = { ...merged.orchestrator, ...v }
    } else {
      merged[k] = v
    }
  }
  return JSON.stringify(merged)
}

/**
 * Merge `{ orchestrator }` into an existing `agySettings` JSON object or file
 * without clobbering unrelated keys.
 */
export function mergeOrchestratorIntoAgySettings(
  baseSettings: string | undefined,
  orchestrator: OrchestratorSettingsPayload | undefined,
  readFile?: (filePath: string) => string,
): string | undefined {
  if (!orchestrator || (orchestrator.planner === undefined && orchestrator.executor === undefined)) {
    const trimmedBase = baseSettings?.trim() ?? ''
    return trimmedBase !== '' ? trimmedBase : undefined
  }
  return mergeAgySettingsPatch(baseSettings, { orchestrator }, readFile)
}
