// Upstream refusals (TOS_VIOLATION / VALIDATION_REQUIRED): one home for the
// patterns, and a characterization suite that pins how every consumer reads the
// real error shapes.
//
// WHY (2026-12-10): the same refusal arrives through several doors — a REST 403
// JSON envelope, agy's stderr, a CLI `[warning]` banner, a warmup probe's
// combined output — and each consumer re-derived its meaning from raw text with
// its own regex. They drifted: one path read the VALIDATION_REQUIRED banner as a
// region-eligibility refusal, another truncated the verification URL, a third
// kept a stale challenge link. The fixtures below are those real shapes (tokens
// and identifiers redacted); the pins record what each consumer answers today so
// a refactor of the shared patterns cannot shift a verdict unnoticed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { FIXTURES_DIR, REPO_ROOT } from '../helpers/paths.ts'
import {
  UPSTREAM_TOS_RE,
  UPSTREAM_VALIDATION_RE,
  detectUpstreamRefusal,
  isTosRefusalText,
  isValidationRequiredText,
} from '../../src/common/upstream-refusal.ts'
import { isTerminalAuthError, isValidationRequiredAuthError } from '../../src/common/pool-health.ts'
import { looksLikeTosViolation, looksLikeValidationRequired } from '../../src/common/types/diagnostics.ts'
import { isAuthoritativeAuthError } from '../../src/common/types/failures.ts'
import { describeWarmupError } from '../../src/features/warmup/policy.ts'
import { classifySummaryRefusal } from '../../src/features/quota/http.ts'

const DIR = join(FIXTURES_DIR, 'upstream-refusal')
const fixture = (name: string): string => readFileSync(join(DIR, name), 'utf8')

// Redacted stand-ins for the one-time challenge token and the appeal form id.
const VAL_URL = 'https://accounts.google.com/v3/signin/continue?plt=REDACTED&continue=https://developers.google.com%2Fgemini-code-assist%2Fauth%2Fauth_success_gemini&sarp=1&scc=1&flowName=GlifWebSignIn&authuser'
const APPEAL_URL = 'https://forms.gle/REDACTEDAPPEALID'

interface Pin {
  file: string
  /** Every text predicate answers the same way for a refusal of this shape. */
  tos: boolean
  validation: boolean
  warmupTerminal: boolean
  warmupAppeal?: string
  warmupValidation?: string
  summary: Record<string, unknown>
}

const PINS: readonly Pin[] = [
  {
    file: 'rest-403-validation-required.json',
    tos: false, validation: true, warmupTerminal: false, warmupValidation: VAL_URL,
    summary: { kind: 'validation_required', status: 403, detail: 'PERMISSION_DENIED', actionUrl: VAL_URL },
  },
  {
    file: 'cli-printmode-validation-required.log.txt',
    tos: false, validation: true, warmupTerminal: false, warmupValidation: VAL_URL,
    summary: { kind: 'validation_required', status: 403, actionUrl: VAL_URL },
  },
  {
    file: 'cli-stderr-validation-required.txt',
    tos: false, validation: true, warmupTerminal: false, warmupValidation: VAL_URL,
    summary: { kind: 'validation_required', status: 403, actionUrl: VAL_URL },
  },
  {
    file: 'rest-403-tos-violation.json',
    tos: true, validation: false, warmupTerminal: true, warmupAppeal: APPEAL_URL,
    summary: { kind: 'tos_violation', status: 403, detail: 'PERMISSION_DENIED', actionUrl: APPEAL_URL },
  },
  {
    file: 'cli-tos-banner.txt',
    tos: true, validation: false, warmupTerminal: true, warmupAppeal: APPEAL_URL,
    summary: { kind: 'tos_violation', status: 403, actionUrl: APPEAL_URL },
  },
  {
    // A bare 403 PERMISSION_DENIED is a free-tier summary refusal, never an
    // account sanction (issue #142).
    file: 'rest-403-no-summary-access.json',
    tos: false, validation: false, warmupTerminal: false,
    summary: { kind: 'no_summary_access', status: 403, detail: 'PERMISSION_DENIED' },
  },
  {
    file: 'cli-billing-403.txt',
    tos: false, validation: false, warmupTerminal: false,
    summary: { kind: 'http', status: 403 },
  },
]

for (const pin of PINS) {
  test(`characterization: every consumer reads ${pin.file} the same way`, () => {
    const text = fixture(pin.file)

    // The three text predicates must agree with each other.
    assert.equal(isTerminalAuthError(text), pin.tos, 'pool-health isTerminalAuthError')
    assert.equal(looksLikeTosViolation(text), pin.tos, 'diagnostics looksLikeTosViolation')
    assert.equal(isValidationRequiredAuthError(text), pin.validation, 'pool-health isValidationRequiredAuthError')
    assert.equal(looksLikeValidationRequired(text), pin.validation, 'diagnostics looksLikeValidationRequired')
    assert.equal(isAuthoritativeAuthError(text), pin.tos || pin.validation, 'failures isAuthoritativeAuthError')
    assert.equal(detectUpstreamRefusal(text), pin.tos ? 'tos_violation' : pin.validation ? 'validation_required' : undefined, 'detectUpstreamRefusal')

    // The warmup probe classification.
    const warmup = describeWarmupError(403, text)
    assert.equal(warmup.terminal, pin.warmupTerminal, 'warmup terminal')
    assert.equal(warmup.appealUrl, pin.warmupAppeal, 'warmup appealUrl')
    assert.equal(warmup.validationUrl, pin.warmupValidation, 'warmup validationUrl')
    if (pin.warmupAppeal) assert.ok(warmup.error.includes(pin.warmupAppeal), 'the appeal link must survive into the error text')
    if (pin.warmupValidation) assert.ok(warmup.error.includes(pin.warmupValidation), 'the verification link must survive into the error text')

    // The REST summary classification.
    assert.deepEqual(classifySummaryRefusal(403, text), pin.summary)
  })
}

test('characterization: a billing suspension banner is NOT a TOS ban for the text predicates', () => {
  // `looksLikeTosViolation` deliberately excludes billing/prepaid refusals: the
  // prose "This service has been disabled in this account" is shared with
  // non-ban billing suspensions (agy 1.5.22+).
  const text = fixture('cli-billing-disabled.txt')
  assert.equal(isTerminalAuthError(text), false)
  assert.equal(looksLikeTosViolation(text), false)
  assert.equal(isAuthoritativeAuthError(text), false)
  assert.equal(detectUpstreamRefusal(text), undefined)
  assert.deepEqual(classifySummaryRefusal(403, text), { kind: 'http', status: 403 })
})

test('known divergence (documented, not endorsed): warmup still treats the billing banner as terminal', () => {
  // `describeWarmupError` keeps its own loose "service has been disabled"
  // phrase without the billing exclusion, so it answers `terminal: true` where
  // every text predicate answers "not TOS". This pin exists so the gap is
  // visible and cannot close (or widen) silently; resolving it is a behaviour
  // change that belongs in its own commit with a warmup regression test.
  const text = fixture('cli-billing-disabled.txt')
  assert.equal(describeWarmupError(403, text).terminal, true)
})

test('the shared patterns keep their documented shapes', () => {
  assert.equal(UPSTREAM_TOS_RE.source, '\\bTOS_VIOLATION\\b|violation of Terms of Service')
  assert.equal(UPSTREAM_VALIDATION_RE.source, '\\bVALIDATION_REQUIRED\\b|verify your account|account verification required')
  assert.equal(isTosRefusalText(undefined), false)
  assert.equal(isTosRefusalText(''), false)
  assert.equal(isValidationRequiredText(undefined), false)
  assert.equal(isValidationRequiredText(''), false)
  assert.equal(isTosRefusalText('PERMISSION_DENIED (code 403): Request had insufficient authentication scopes.'), false)
})

test('detectUpstreamRefusal: a terminal ban always wins over a recoverable challenge', () => {
  assert.equal(detectUpstreamRefusal(''), undefined)
  assert.equal(detectUpstreamRefusal(undefined), undefined)
  assert.equal(detectUpstreamRefusal('429 RESOURCE_EXHAUSTED: Individual quota reached.'), undefined)
  assert.equal(detectUpstreamRefusal('PERMISSION_DENIED: VALIDATION_REQUIRED'), 'validation_required')
  assert.equal(detectUpstreamRefusal('Account ineligible: Verify your account to continue.'), 'validation_required')
  assert.equal(detectUpstreamRefusal('account verification required'), 'validation_required')
  assert.equal(detectUpstreamRefusal('TOS_VIOLATION: violation of Terms of Service'), 'tos_violation')
  // Same body carries both: a ban must never be downgraded to a challenge.
  assert.equal(
    detectUpstreamRefusal('TOS_VIOLATION — violation of Terms of Service. Verify your account to continue.'),
    'tos_violation',
  )
})

test('unified: the validation phrase set is the same for every consumer', () => {
  // agy's own hint line ("Please verify your account in your browser to
  // continue:") used to be recognised by the pool flag but not by the turn
  // classifier, so the account was flagged "needs verification" while the turn
  // reported a plain process exit. One phrase set for all consumers.
  const hint = 'Please verify your account in your browser to continue:'
  assert.equal(isValidationRequiredAuthError(hint), true)
  assert.equal(looksLikeValidationRequired(hint), true)
  assert.equal(isAuthoritativeAuthError(hint), true)
})

test('single home: refusal regex literals live only in common/upstream-refusal.ts', () => {
  // The regex literals are what drifted. Comparisons against the lowercase
  // reason ids and the uppercase tag strings are fine; a fresh pattern that
  // re-derives the refusal from text is not. The ambiguous prose banner
  // ("This service has been disabled in this account", shared with billing
  // suspensions) is deliberately outside this guard: its two policy wrappers
  // and their known divergence are pinned above.
  const allowed = 'src/common/upstream-refusal.ts'
  const offenders: string[] = []
  const phrases = /VALIDATION_REQUIRED|TOS_VIOLATION|[Vv]erify your account|violation of Terms of Service/
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (!full.endsWith('.ts')) continue
      const rel = full.slice(REPO_ROOT.length + 1)
      if (rel === allowed) continue
      const sf = ts.createSourceFile(full, readFileSync(full, 'utf8'), ts.ScriptTarget.Latest, true)
      const visit = (node: ts.Node): void => {
        if (ts.isRegularExpressionLiteral(node) && phrases.test(node.text)) offenders.push(`${rel}: ${node.text}`)
        ts.forEachChild(node, visit)
      }
      visit(sf)
    }
  }
  walk(join(REPO_ROOT, 'src'))
  assert.deepEqual(offenders, [], 'add the pattern to common/upstream-refusal.ts and import the predicate instead')
})

test('fixtures carry no live secrets', () => {
  for (const name of readdirSync(DIR)) {
    const text = fixture(name)
    assert.equal(/plt=AK|@gmail\.com|ya29\.|1\/\/0[A-Za-z0-9]|AIza[0-9A-Za-z_-]{20}/.test(text), false, `${name} must stay redacted`)
  }
})
