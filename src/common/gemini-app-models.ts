// THE one place that names Gemini App (Task Mode) desktop models.
//
// Ground truth: the model menu of /Applications/Gemini.app 1.156.8.1774
// (macOS) — three entries, labelled by the app as:
//   日常帮助        → 4 Hydrogen
//   更深入的分析    → 4 Neon   (the model the app calls "Neon", not Argon)
//   代码和复杂工作  → 4 Carbon
//
// The provider adapter and the host service both read this list; never
// hardcode another Gemini App model id anywhere else.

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
  { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen (Task)', category: '日常帮助', contextWindow: 1_000_000 },
  { id: 'gemini-4-neon', name: 'Gemini 4 Neon (Task)', category: '更深入的分析', contextWindow: 1_000_000 },
  { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon (Task)', category: '代码和复杂工作', contextWindow: 1_000_000 },
]

/** Lookup by model id (case-insensitive); `undefined` when the App cannot serve it. */
export function findGeminiAppModel(id: string): GeminiAppModelDef | undefined {
  const clean = (id ?? '').trim().toLowerCase()
  if (clean === '') return undefined
  return GEMINI_APP_MODEL_LINEUP.find((m) => m.id === clean)
}

export function isGeminiAppModel(id: string): boolean {
  return findGeminiAppModel(id) !== undefined
}
