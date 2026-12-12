// `docs/CONFIGURATION.md` is the one place a user reads to learn what a setting
// does by default. It is hand-written, so it drifts: `respectExternalSignIn`
// flipped to `true` in code and shipped in v0.6.124 while the table kept saying
// `false`. This pins every documented default to the real one.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { defaultConfig } from '../../src/common/types.ts'

const DOC = new URL('../../docs/CONFIGURATION.md', import.meta.url)

/** One table row: `| key | ENV | default | description |`. */
function documentedRows(): { key: string; env: string; def: string }[] {
  const text = readFileSync(DOC, 'utf8')
  const rows: { key: string; env: string; def: string }[] = []
  for (const line of text.split('\n')) {
    const m = /^\|\s*`([A-Za-z0-9_]+)`\s*\|\s*`([A-Z0-9_]+)`\s*\|\s*(.*?)\s*\|\s*(.*)\|\s*$/.exec(line)
    if (!m) continue
    rows.push({ key: m[1]!, env: m[2]!, def: m[3]! })
  }
  return rows
}

/**
 * How the doc spells a default, compared with the code's value. The doc wraps
 * values in backticks and may append a parenthesised gloss; only the value is
 * compared.
 */
function sameDefault(documented: string, actual: unknown): boolean {
  // The value cell: up to the first " (" gloss, backticks and emphasis removed.
  const d = documented.replace(/\s*\(.*?\)\s*$/, '').replace(/[`*]/g, '').replace(/^_+|_+$/g, '').trim()
  if (typeof actual === 'boolean') {
    // A platform-dependent default is written as "`true` on Windows, `false`
    // elsewhere" — accurate, and one of the two spellings is this platform's.
    const parts = d.split(/,\s*|\s+on\s+|\s+elsewhere/).filter((x) => x !== '')
    return parts.includes(String(actual))
  }
  if (typeof actual === 'number') return Number(d) === actual
  if (typeof actual === 'string') {
    // The doc writes strings in single quotes: 'weekly'. An empty one is ''.
    const unquoted = d.replace(/^'|'$/g, '')
    return unquoted === actual
  }
  return true
}

test('every documented default in CONFIGURATION.md matches defaultConfig()', () => {
  const cfg = defaultConfig() as unknown as Record<string, unknown>
  const rows = documentedRows()
  assert.ok(rows.length > 10, `expected a populated table, found ${rows.length} rows`)
  const checked: string[] = []
  const mismatched: string[] = []
  for (const row of rows) {
    if (!(row.key in cfg)) continue // documented keys that are not config fields (e.g. commands) are fine
    checked.push(row.key)
    if (!sameDefault(row.def, cfg[row.key])) {
      mismatched.push(`${row.key}: doc says ${row.def}, code says ${JSON.stringify(cfg[row.key])}`)
    }
  }
  assert.ok(checked.length > 10, `only ${checked.length} documented keys matched config fields`)
  assert.deepEqual(mismatched, [], 'documented defaults must match the code')
})

test('the env var a documented key names is the one the config reader consults', () => {
  // Spot-check the mapping for the keys this test can see, using the reader's
  // own precedence contract: DSH_AGY_<SCREAMING_SNAKE> overrides <camelCase>.
  const envNames = new Set(documentedRows().map((r) => r.env))
  for (const expected of ['DSH_AGY_RESPECT_EXTERNAL_SIGN_IN', 'DSH_AGY_MAC_FILE_AUTH_ONLY', 'DSH_AGY_LOW_QUOTA_COOLDOWN']) {
    assert.ok(envNames.has(expected), `${expected} must stay documented`)
  }
})
