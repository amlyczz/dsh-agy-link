// Upstream account refusals (TOS_VIOLATION / VALIDATION_REQUIRED): the ONE
// home for the patterns that recognise them in raw upstream text.
//
// WHY (live 2026-12-10): the same refusal arrives through several doors — a
// REST 403 JSON envelope, agy's stderr, a CLI `[warning]` banner, a warmup
// probe's combined output, a stream-json result envelope — and every consumer
// re-derived its meaning from that text with its own regex. The copies drifted:
// one path read the VALIDATION_REQUIRED banner as a region-eligibility refusal,
// another recognised only "Verify your account to continue" while the pool flag
// recognised the broader phrase, a third kept a stale challenge link.
//
// Contract:
//   - This module owns the PATTERNS and the kind. Each consumer keeps its own
//     POLICY (quarantine, rotate, stop the turn, surface a link) — those differ
//     on purpose and are not merged here.
//   - A fresh regex literal naming either refusal belongs in this file, nowhere
//     else (`test/common/upstream-refusal.test.ts` enforces it).
//   - It must stay a leaf: `common/` only. The verification/appeal LINK is not
//     extracted here; see `action-url.ts`.
//
// Deliberately NOT in these patterns: the prose banner "This service has been
// disabled in this account". It is shared with non-ban billing suspensions
// (agy 1.5.22+), so whether it counts as a terminal ban is a policy decision
// with a billing exclusion — see `looksLikeTosViolation` in
// `common/types/diagnostics.ts`.

/** Terminal Google suspension: sticky quarantine, only an explicit re-login lifts it (issue #114). */
export const UPSTREAM_TOS_RE = /\bTOS_VIOLATION\b|violation of Terms of Service/i

/**
 * Temporary Google account challenge: recoverable through the verification
 * URL. The phrase set is deliberately the SAME for every consumer — agy's own
 * wording is "Verify your account to continue." / "Please verify your account
 * in your browser to continue:", and a narrower copy made the turn classifier
 * disagree with the account flag it was raised for.
 */
export const UPSTREAM_VALIDATION_RE = /\bVALIDATION_REQUIRED\b|verify your account|account verification required/i

export type UpstreamRefusalKind = 'tos_violation' | 'validation_required'

export function isTosRefusalText(text?: string): boolean {
  return typeof text === 'string' && UPSTREAM_TOS_RE.test(text)
}

export function isValidationRequiredText(text?: string): boolean {
  return typeof text === 'string' && UPSTREAM_VALIDATION_RE.test(text)
}

/**
 * Which refusal `text` carries, or undefined when it carries none.
 *
 * TOS wins when a body names both: a terminal ban must never be downgraded to
 * a recoverable challenge just because Google also asked the user to "verify
 * your account".
 */
export function detectUpstreamRefusal(text?: string): UpstreamRefusalKind | undefined {
  if (isTosRefusalText(text)) return 'tos_violation'
  if (isValidationRequiredText(text)) return 'validation_required'
  return undefined
}
