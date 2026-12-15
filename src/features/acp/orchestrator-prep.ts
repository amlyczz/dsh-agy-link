// Persist Orchestrator role settings before an ACP turn (issue #204).
//
// Kept out of run-attempt.ts so the dispatch file stays within its module
// budget, and because this is a POLICY decision worth testing on its own:
// which settings get persisted, when the process key must change, and when the
// caller must fall back to the CLI path (where `--settings` is passed inline).
import { existsSync, readFileSync } from 'node:fs'
import type { PluginConfig } from '../../common/types.ts'
import { isGatewayAccountId, isGeminiKeyAccountId, type RouteTier } from '../../common/routing-types.ts'
import { buildOrchestratorSettingsObject, isOrchestratorModel } from '../../common/orchestrator.ts'
import { resolveModelSlug } from '../../domain/models/parse.ts'
import { agySettingsFilePath, syncAccountSettingsFileAt } from '../../runtime/agy/settings-sync.ts'
import { accountHome, readGatewayFingerprint, readGeminiKeyFingerprint, resolveProxy, type AccountEnvRef } from '../../runtime/net/account-env.ts'

export type OrchestratorPrep =
  | { ok: true; settingsTag?: string }
  | { ok: false; reason: 'merge-failed' }

function diskHasUseG1Credits(file: string): boolean {
  if (!existsSync(file)) return false
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8').trim()) as { useG1Credits?: unknown }
    return parsed?.useG1Credits !== undefined
  } catch {
    return false
  }
}

/**
 * Write the configured planner/executor seats and/or `useG1Credits` toggle to
 * the account's `settings.json`, returning the tag that must be part of the ACP
 * process key so setting changes spawn a fresh resident process.
 */
export function prepareOrchestratorSettingsForAcp(input: {
  cfg: PluginConfig
  activeModel: string
  account: (AccountEnvRef & { useG1Credits?: boolean }) | undefined
  routeTier?: RouteTier
  skipOrchestrator?: boolean
  log?: (msg: string) => void
}): OrchestratorPrep {
  if (isGatewayAccountId(input.account?.id)) {
    const fp = readGatewayFingerprint(input.cfg) ?? 'default'
    return { ok: true, settingsTag: `gw:${fp}` }
  }
  if (isGeminiKeyAccountId(input.account?.id)) {
    const fp = readGeminiKeyFingerprint(input.account?.id, input.cfg.geminiBaseUrl, resolveProxy(input.account, input.cfg) ?? '') ?? 'default'
    return { ok: true, settingsTag: `gkey:${fp}` }
  }
  const effectiveModel = resolveModelSlug(
    input.activeModel === '' ? input.cfg.defaultModel : input.activeModel,
  )
  const isOrch = input.skipOrchestrator !== true && isOrchestratorModel(effectiveModel)
  const effectiveG1 = input.routeTier === 'pool_credits'
    ? true
    : input.routeTier === 'pool_free'
      ? false
      : (input.account?.useG1Credits !== undefined ? input.account.useG1Credits : Boolean(input.cfg.useG1Credits))
  const file = agySettingsFilePath(accountHome(input.account))
  const needsG1Sync = effectiveG1 || diskHasUseG1Credits(file)
  if (!isOrch && !needsG1Sync) return { ok: true }

  const payload = isOrch ? buildOrchestratorSettingsObject(input.cfg) : undefined
  const sync = syncAccountSettingsFileAt(file, {
    ...(isOrch ? { orchestrator: payload, clearRemovedSeats: true } : {}),
    useG1Credits: effectiveG1,
  })
  if (sync === 'skipped') {
    input.log?.(`[agy-link] settings could not be merged into ${file} — using the CLI path so --settings still applies`)
    return { ok: false, reason: 'merge-failed' }
  }
  if (sync === 'written') {
    input.log?.(`[agy-link] settings updated in ${file} — the next ACP process will read them`)
  }
  const orchTag = payload === undefined ? '' : JSON.stringify(payload)
  const g1Tag = effectiveG1 ? 'g1:1' : ''
  const combinedTag = orchTag !== '' && g1Tag !== ''
    ? `${orchTag}|${g1Tag}`
    : (orchTag || g1Tag)
  return combinedTag === '' ? { ok: true } : { ok: true, settingsTag: combinedTag }
}