// Rough prompt-size token estimate used only for compaction-card telemetry.
// ASCII text compresses to ~3.5 chars/token; non-ASCII (CJK, full-width
// punctuation, emoji UTF-16 units) is counted ~1 token per code unit. O(n),
// allocation-free, deliberately biased to avoid under-reporting CJK prompts.

export function estimatePromptTokens(text: string): number {
  if (!text) return 0
  let wide = 0
  let ascii = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) wide += 1
    else ascii += 1
  }
  return Math.ceil(ascii / 3.5 + wide)
}
