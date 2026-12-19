// THE one place that names Gemini App (Task Mode) desktop models.
//
// Ground truth: live desktop model menu (Gemini.exe 1.29.2 / macOS Gemini.app):
//   Everyday help (日常帮助)        → Helium
//   Deeper analysis (更深入的分析)  → Neon
//   Code & complex work (代码和复杂工作) → Carbon
//
// Legacy `gemini-4-hydrogen` remains recognized for older macOS 1.156.x builds
// and persisted session history without appearing as the primary current entry.

export interface GeminiAppModelDef {
  /** Stable id shared with the Antigravity catalog so DSH model memory/history keeps working. */
  readonly id: string
  /** Display name shown in the DSH model picker (grouped under "Gemini App (Task Mode)"). */
  readonly name: string
  /** The app's own role label for the model (shown as description in the picker). */
  readonly category: string
  readonly contextWindow: number
}

export const GEMINI_APP_MODEL_LINEUP: readonly GeminiAppModelDef[] = [
  { id: 'gemini-helium', name: 'Gemini Helium (Task)', category: '日常帮助', contextWindow: 1_000_000 },
  { id: 'gemini-4-neon', name: 'Gemini 4 Neon (Task)', category: '更深入的分析', contextWindow: 1_000_000 },
  { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon (Task)', category: '代码和复杂工作', contextWindow: 1_000_000 },
]

const LEGACY_GEMINI_APP_MODELS: readonly GeminiAppModelDef[] = [
  { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen (Task)', category: '日常帮助 (旧版)', contextWindow: 1_000_000 },
]

/**
 * Filter `GEMINI_APP_MODEL_LINEUP` to the models actually unlocked on the
 * current Gemini App account. When `availableModels` has not been probed yet
 * (undefined or empty), returns the full lineup so no model is hidden prematurely.
 */
export function filterGeminiAppLineup(availableModels?: readonly string[]): readonly GeminiAppModelDef[] {
  if (!availableModels || availableModels.length === 0) return GEMINI_APP_MODEL_LINEUP
  const allowed = new Set(availableModels.map((id) => id.trim().toLowerCase()).filter(Boolean))
  if (allowed.size === 0) return GEMINI_APP_MODEL_LINEUP
  const filtered = GEMINI_APP_MODEL_LINEUP.filter((m) => allowed.has(m.id))
  return filtered.length > 0 ? filtered : GEMINI_APP_MODEL_LINEUP
}

/** Lookup by model id (case-insensitive); `undefined` when the App cannot serve it. */
export function findGeminiAppModel(id: string): GeminiAppModelDef | undefined {
  const clean = (id ?? '').trim().toLowerCase()
  if (clean === '') return undefined
  return GEMINI_APP_MODEL_LINEUP.find((m) => m.id === clean)
    ?? LEGACY_GEMINI_APP_MODELS.find((m) => m.id === clean)
}

export function isGeminiAppModel(id: string): boolean {
  return findGeminiAppModel(id) !== undefined
}

/** True when a model + turn purpose can be served by the Gemini App channel. */
export function isGeminiAppCompatibleModel(id: string, purpose?: string): boolean {
  const cleanPurpose = typeof purpose === 'string' ? purpose.trim() : ''
  if (cleanPurpose !== '' && cleanPurpose !== 'chat') return false
  return isGeminiAppModel(id)
}

/** Map a DSH model id to the short display token inside Gemini App's mode picker (e.g. `Helium`, `Neon`, `Carbon`). */
export function targetModelPickerHint(id?: string): string | undefined {
  const clean = (id ?? '').trim().toLowerCase()
  if (!clean) return undefined
  if (clean.includes('helium')) return 'Helium'
  if (clean.includes('neon')) return 'Neon'
  if (clean.includes('carbon')) return 'Carbon'
  if (clean.includes('hydrogen')) return 'Hydrogen'
  return undefined
}
