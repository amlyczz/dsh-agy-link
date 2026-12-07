// Persist the Orchestrator role selection where a resident `agy acp` process
// actually reads it (issue #204).
//
// The CLI path passes `--settings` per invocation. ACP has no such flag: the
// server reads `<gemini-home>/antigravity-cli/settings.json` at STARTUP, so a
// long-lived process only honours planner/executor changes that were on disk
// before it spawned.
//
// Rules:
//   * never touch a file we cannot parse — a corrupt setting must not turn into
//     "the plugin deleted my AGY configuration";
//   * merge, never replace: unrelated keys (and unknown nested orchestrator
//     keys) stay byte-for-byte intact;
//   * report whether the file actually changed so the caller only recycles ACP
//     processes when there is something new to pick up.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tryWriteFileAtomic } from '../../common/atomic-write.ts'
import type { OrchestratorSettingsPayload } from '../../common/orchestrator.ts'
import { mergeOrchestratorIntoAgySettings } from '../../common/orchestrator.ts'

export type SettingsSyncResult = 'written' | 'unchanged' | 'skipped'

/** `settings.json` path for an agy HOME (isolated account dir or the real user home). */
export function agySettingsFilePath(home: string): string {
  return join(home, '.gemini', 'antigravity-cli', 'settings.json')
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The orchestrator object an on-disk settings document already carries. */
function readOrchestrator(raw: string): Record<string, unknown> | null | 'invalid' {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!isPlainObject(parsed)) return 'invalid'
    return isPlainObject(parsed.orchestrator) ? parsed.orchestrator : null
  } catch {
    return 'invalid'
  }
}

function clearOrUpdateSeats(
  file: string,
  base: string | undefined,
  payload: OrchestratorSettingsPayload | undefined,
): SettingsSyncResult {
  const hasSeats = Boolean(payload && (payload.planner !== undefined || payload.executor !== undefined))
  if (base === undefined || base.trim() === '') {
    if (!hasSeats) return 'unchanged'
    const merged = mergeOrchestratorIntoAgySettings(base, payload)
    if (merged === undefined || merged.trim() === '') return 'skipped'
    return tryWriteFileAtomic(file, merged.endsWith('\n') ? merged : merged + '\n') ? 'written' : 'skipped'
  }
  let parsed: unknown
  try { parsed = JSON.parse(base.trim()) } catch { return 'skipped' }
  if (!isPlainObject(parsed)) return 'skipped'
  const existing = isPlainObject(parsed.orchestrator) ? parsed.orchestrator : null
  const wantPlanner = payload?.planner
  const wantExecutor = payload?.executor
  if ((existing?.planner) === wantPlanner && (existing?.executor) === wantExecutor) return 'unchanged'
  const nextOrch: Record<string, unknown> = existing ? { ...existing } : {}
  if (wantPlanner === undefined) delete nextOrch.planner
  else nextOrch.planner = wantPlanner
  if (wantExecutor === undefined) delete nextOrch.executor
  else nextOrch.executor = wantExecutor
  const nextDoc: Record<string, unknown> = { ...parsed }
  if (Object.keys(nextOrch).length === 0) delete nextDoc.orchestrator
  else nextDoc.orchestrator = nextOrch
  return tryWriteFileAtomic(file, JSON.stringify(nextDoc, null, 2) + '\n') ? 'written' : 'skipped'
}

/**
 * Merge `payload` into the settings document at `file`.
 *
 * Returns `'unchanged'` when the two role fields already match, `'written'`
 * after a successful atomic write, and `'skipped'` when there is nothing to
 * write or the existing document cannot be parsed safely.
 */
export function syncOrchestratorSettingsFileAt(
  file: string,
  payload: OrchestratorSettingsPayload | undefined,
  opts: { clearRemovedSeats?: boolean } = {},
): SettingsSyncResult {
  const hasSeats = Boolean(payload && (payload.planner !== undefined || payload.executor !== undefined))
  if (!hasSeats && !opts.clearRemovedSeats) return 'skipped'
  let base: string | undefined
  if (existsSync(file)) {
    try {
      base = readFileSync(file, 'utf8')
    } catch {
      return 'skipped'
    }
  }
  if (opts.clearRemovedSeats) return clearOrUpdateSeats(file, base, payload)
  const existing = base === undefined ? null : readOrchestrator(base)
  if (existing === 'invalid') return 'skipped'
  const alreadyThere =
    existing !== null
    && (payload!.planner === undefined || existing.planner === payload!.planner)
    && (payload!.executor === undefined || existing.executor === payload!.executor)
  if (alreadyThere) return 'unchanged'
  const merged = mergeOrchestratorIntoAgySettings(base, payload)
  if (merged === undefined || merged.trim() === '') return 'skipped'
  return tryWriteFileAtomic(file, merged.endsWith('\n') ? merged : merged + '\n') ? 'written' : 'skipped'
}

export interface AccountSettingsSyncOpts {
  orchestrator?: OrchestratorSettingsPayload | undefined
  clearRemovedSeats?: boolean
  /** When `true`, writes `"useG1Credits": true`; when `false`, removes `"useG1Credits"` if set. */
  useG1Credits?: boolean | undefined
}

/**
 * Merge orchestrator seats and optional `useG1Credits` toggle into `<home>/.gemini/antigravity-cli/settings.json`.
 * Never creates or touches a file when nothing needs to be written or cleared.
 */
export function syncAccountSettingsFileAt(file: string, opts: AccountSettingsSyncOpts): SettingsSyncResult {
  const orchSeats = Boolean(opts.orchestrator && (opts.orchestrator.planner !== undefined || opts.orchestrator.executor !== undefined))
  const wantOrchSync = orchSeats || Boolean(opts.clearRemovedSeats)
  const wantG1 = opts.useG1Credits === true
  const clearG1 = opts.useG1Credits === false
  let base: string | undefined
  if (existsSync(file)) {
    try {
      base = readFileSync(file, 'utf8')
    } catch {
      return 'skipped'
    }
  } else if (!orchSeats && !wantG1) {
    return 'unchanged'
  }

  let workingDoc: Record<string, unknown> = {}
  if (base !== undefined && base.trim() !== '') {
    try {
      const parsed: unknown = JSON.parse(base.trim())
      if (!isPlainObject(parsed)) return 'skipped'
      workingDoc = { ...parsed }
    } catch {
      return 'skipped'
    }
  }

  let changed = false
  if (wantOrchSync) {
    const existing = isPlainObject(workingDoc.orchestrator) ? workingDoc.orchestrator : null
    if (opts.clearRemovedSeats) {
      const wantP = opts.orchestrator?.planner
      const wantE = opts.orchestrator?.executor
      if ((existing?.planner) !== wantP || (existing?.executor) !== wantE) {
        const nextOrch: Record<string, unknown> = existing ? { ...existing } : {}
        if (wantP === undefined) delete nextOrch.planner
        else nextOrch.planner = wantP
        if (wantE === undefined) delete nextOrch.executor
        else nextOrch.executor = wantE
        if (Object.keys(nextOrch).length === 0) delete workingDoc.orchestrator
        else workingDoc.orchestrator = nextOrch
        changed = true
      }
    } else if (orchSeats) {
      const needP = opts.orchestrator!.planner !== undefined && existing?.planner !== opts.orchestrator!.planner
      const needE = opts.orchestrator!.executor !== undefined && existing?.executor !== opts.orchestrator!.executor
      if (needP || needE) {
        workingDoc.orchestrator = {
          ...(existing ?? {}),
          ...(opts.orchestrator!.planner !== undefined ? { planner: opts.orchestrator!.planner } : {}),
          ...(opts.orchestrator!.executor !== undefined ? { executor: opts.orchestrator!.executor } : {}),
        }
        changed = true
      }
    }
  }

  if (wantG1 && workingDoc.useG1Credits !== true) {
    workingDoc.useG1Credits = true
    changed = true
  } else if (clearG1 && 'useG1Credits' in workingDoc) {
    delete workingDoc.useG1Credits
    changed = true
  }

  if (!changed) return 'unchanged'
  return tryWriteFileAtomic(file, JSON.stringify(workingDoc, null, 2) + '\n') ? 'written' : 'skipped'
}