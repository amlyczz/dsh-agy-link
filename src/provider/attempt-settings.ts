// Attempt `--settings` assembly: combines user agySettings with Orchestrator
// role seats and `useG1Credits` (AI Credits overage) resolution.
import { readFileSync } from 'node:fs'
import type { PluginConfig } from '../common/types.ts'
import type { ManagedAccount, RouteTier } from '../common/pool-types.ts'
import { buildOrchestratorSettingsObject, isOrchestratorModel, mergeAgySettingsPatch } from '../common/orchestrator.ts'
import { resolveModelSlug } from '../domain/models/parse.ts'

export interface AttemptSettingsInput {
  activeModel: string
  agySettings?: string
  cfg: PluginConfig
  account?: Pick<ManagedAccount, 'useG1Credits'>
  routeTier?: RouteTier
}

/** Resolve effective `useG1Credits` with per-account override taking precedence. */
export function effectiveUseG1CreditsFor(
  cfg: Pick<PluginConfig, 'useG1Credits'>,
  account?: Pick<ManagedAccount, 'useG1Credits'>,
): boolean {
  return account?.useG1Credits !== undefined ? account.useG1Credits : Boolean(cfg.useG1Credits)
}

/**
 * Resolve effective `--settings` for an attempt: merges configured Orchestrator
 * planner/executor overrides and explicit `useG1Credits` overrides.
 */
export function resolveEffectiveAgySettings(
  input: AttemptSettingsInput,
  effortsForModel?: (modelId: string) => readonly string[] | null | undefined,
): string | undefined {
  const baseSettings = (input.agySettings ?? input.cfg.agySettings).trim()
  const activeModel = input.activeModel === '' ? input.cfg.defaultModel : input.activeModel
  const effectiveModel = resolveModelSlug(activeModel)
  const orchestrator = isOrchestratorModel(effectiveModel)
    ? buildOrchestratorSettingsObject(input.cfg, effortsForModel)
    : undefined
  const patch: Record<string, unknown> = {}
  if (orchestrator && (orchestrator.planner !== undefined || orchestrator.executor !== undefined)) {
    patch.orchestrator = orchestrator
  }
  const wantG1 = input.routeTier === 'pool_credits'
    ? true
    : input.routeTier === 'pool_free' || input.routeTier === 'gemini_api_key' || input.routeTier === 'llm_gateway'
      ? false
      : effectiveUseG1CreditsFor(input.cfg, input.account)
  if (wantG1) {
    patch.useG1Credits = true
  } else if (
    input.account?.useG1Credits === false
    || (input.routeTier === 'pool_free' && effectiveUseG1CreditsFor(input.cfg, input.account))
  ) {
    // Explicit per-account false or L1 free-tier guard overrides any inherited settings.json value.
    patch.useG1Credits = false
  }
  return mergeAgySettingsPatch(
    baseSettings === '' ? undefined : baseSettings,
    Object.keys(patch).length > 0 ? patch : undefined,
    (filePath) => readFileSync(filePath, 'utf8'),
  )
}

/**
 * True when the ONLY reason `resolveEffectiveAgySettings` returns a value is
 * keys managed directly by ACP `settings.json` sync (Orchestrator seats and/or
 * `useG1Credits`) — i.e. the user has no free-form `agySettings` of their own.
 */
export function orchestratorSettingsCoveredByAcp(
  input: AttemptSettingsInput,
): boolean {
  if ((input.agySettings ?? input.cfg.agySettings).trim() !== '') return false
  const activeModel = input.activeModel === '' ? input.cfg.defaultModel : input.activeModel
  const isOrch = isOrchestratorModel(resolveModelSlug(activeModel))
    && buildOrchestratorSettingsObject(input.cfg) !== undefined
  const wantG1 = input.routeTier === 'pool_credits'
    ? true
    : input.routeTier === 'pool_free' || input.routeTier === 'gemini_api_key' || input.routeTier === 'llm_gateway'
      ? false
      : effectiveUseG1CreditsFor(input.cfg, input.account)
  const hasG1 = wantG1 || input.account?.useG1Credits === false || (input.routeTier === 'pool_free' && effectiveUseG1CreditsFor(input.cfg, input.account))
  return isOrch || hasG1
}
