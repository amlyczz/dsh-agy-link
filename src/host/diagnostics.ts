// /agy doctor (spec ADR-14): writes a markdown diagnostic report with the
// agy environment, catalog state, config snapshot, bindings, and the raw
// ring buffer of the last stream-json run — with auth URLs, codes, and
// token-shaped strings redacted before anything hits disk.
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describeStartupCost } from './boot-maintenance.ts'
import { findDuplicateEmailGroups } from '../common/account-duplicates.ts'
import { agyMcpConfigPath } from './mcp-bridge.ts'
import { stateDir } from '../common/config.ts'
import { maskHttpUrl, redactSecretsInText } from '../common/proxy-validate.ts'
import type { PluginConfig } from '../common/types.ts'
import { agyBinDiagnostics } from '../runtime/agy/bin.ts'
import { describeAgyAutoUpdate } from './auto-updater.ts'
import type { ModelCatalog } from './models.ts'
import type { SessionStore } from './sessions.ts'

export interface DoctorDeps {
  cfg: () => PluginConfig
  bin: () => string | null
  version: () => string | null
  catalog: () => ModelCatalog
  store: () => SessionStore
  recentLines: () => readonly string[];
  /** Pool accounts, for the startup-cost section. */
  accounts?: () => readonly { id: string; dir?: string; systemHome?: boolean }[]
  /** Models agy refused `--effort` for (issue #67); absent = none known. */
  effortUnsupported?: () => readonly string[]
}

/**
 * Redact user:pass credentials from a proxy URL for display in command output
 * and reports. The full URL (with embedded credentials) stays in config only.
 */
export function redactProxyUrl(url: string): string {
  if (url === '') return url
  try {
    const u = new URL(url)
    if (u.username !== '' || u.password !== '') {
      u.username = u.username !== '' ? '***' : ''
      u.password = u.password !== '' ? '***' : ''
      return u.toString()
    }
    return url
  } catch {
    return '<proxy-url-redacted>'
  }
}

/** Redact auth URLs, long tokens, and authorization codes. */
export function redactLine(line: string): string {
  let out = line
  out = out.replace(/https:\/\/accounts\.google\.com\/\S+/g, '<auth-url-redacted>')
  // Google authorization codes look like "4/0Af..." or "4/1Af..." (single leading 4/).
  out = out.replace(/\b4\/[0-9A-Za-z._-]{16,}/g, '4/<code-redacted>')
  out = out.replace(/ya29\.[A-Za-z0-9._-]+/g, '<oauth-token-redacted>')
  out = out.replace(/Bearer\s+\S+/gi, 'Bearer <redacted>')
  // Google OAuth refresh tokens ("1//0…") and AIza API keys did not match any
  // rule above and landed in the doctor report verbatim when agy echoed them.
  out = out.replace(/\b1\/\/0[A-Za-z0-9._-]{10,}/g, '<oauth-refresh-token-redacted>')
  out = out.replace(/\bAIza[0-9A-Za-z_-]{30,}\b/g, '<api-key-redacted>')
  // OIDC/JWT id_tokens (Google's id_token is a JWT: header.payload.signature)
  // and provider secret keys that do not share the AIza shape.
  out = out.replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g, '<jwt-redacted>')
  out = out.replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, '<api-key-redacted>')
  out = out.replace(/\bGOCSPX-[A-Za-z0-9_-]{10,}\b/g, '<api-key-redacted>')
  out = redactSecretsInText(out)
  return out
}

export function writeDoctorReport(deps: DoctorDeps): string {
  const cfg = deps.cfg()
  const cat = deps.catalog().get()
  const bindings = deps.store().all()
  const lines: string[] = []
  lines.push('# dsh-agy-link diagnostic report')
  lines.push('')
  lines.push('- generated: ' + new Date().toISOString())
  lines.push('- agy binary: ' + (deps.bin() ?? 'NOT FOUND'))
  lines.push('- agy version: ' + (deps.version() ?? 'unknown'))
  // A missing binary is the most common support case: list every probed
  // location so the report shows where the plugin looked, and how to point it
  // at a binary installed outside those locations.
  if (deps.bin() === null) {
    const diag = agyBinDiagnostics(cfg)
    lines.push('- agy lookup: NOT FOUND — probed ' + diag.probed.length + ' location(s)')
    for (const p of diag.probed) lines.push('  - ' + p)
    lines.push('- agy lookup: install hint — ' + diag.installHint)
    lines.push('- agy lookup: override — set plugin config agyBin, or the DSH_AGY_BIN environment variable')
  }
  // Issue #49: whether spawns pre-empt agy's `--bg-updater` console flash.
  lines.push(
    '- agy auto-updater: ' +
      (cfg.suppressAgyAutoUpdate ? describeAgyAutoUpdate() : 'not suppressed (suppressAgyAutoUpdate=false)'),
  )
  // Issue #265: name the effective CloudCode endpoint so a typo (which would
  // silently redirect model traffic) is visible instead of invisible.
  const cloudCode = (cfg.cloudCodeUrl || process.env.CLOUD_CODE_URL || '').trim()
  lines.push('- cloudcode endpoint: ' + (cloudCode === '' ? 'default upstream' : redactProxyUrl(cloudCode)))
  // The full config is dumped for support: scrub values that can carry
  // credentials (proxyUrl, agySettings) instead of emitting them into a 0644 file.
  const cfgDump: Record<string, unknown> = { ...cfg, extraArgs: cfg.extraArgs.length }
  if (typeof cfgDump.proxyUrl === 'string' && cfgDump.proxyUrl !== '') {
    cfgDump.proxyUrl = redactProxyUrl(cfgDump.proxyUrl as string)
  }
  if (typeof cfgDump.cloudCodeUrl === 'string' && cfgDump.cloudCodeUrl !== '') {
    cfgDump.cloudCodeUrl = redactProxyUrl(cfgDump.cloudCodeUrl as string)
  }
  if (typeof cfgDump.geminiBaseUrl === 'string' && cfgDump.geminiBaseUrl !== '') {
    cfgDump.geminiBaseUrl = redactLine(maskHttpUrl(cfgDump.geminiBaseUrl as string) ?? '')
  }
  if (typeof cfgDump.gatewayUrl === 'string' && cfgDump.gatewayUrl !== '') {
    cfgDump.gatewayUrl = redactLine(maskHttpUrl(cfgDump.gatewayUrl as string) ?? '')
  }
  if (typeof cfgDump.gatewayProxyUrl === 'string' && cfgDump.gatewayProxyUrl !== '') {
    cfgDump.gatewayProxyUrl = redactProxyUrl(cfgDump.gatewayProxyUrl as string)
  }
  if (typeof cfgDump.agySettings === 'string' && cfgDump.agySettings !== '') {
    cfgDump.agySettings = redactLine(cfgDump.agySettings)
  }
  lines.push('- plugin config: ' + JSON.stringify(cfgDump))
  lines.push('- catalog: ' + cat.source + ' — ' + cat.models.length + ' models' + (cat.lastError === undefined ? '' : ' — error: ' + cat.lastError))
  for (const m of cat.models) {
    lines.push('  - ' + m.id + (m.efforts ? ' [' + m.efforts.join('/') + ']' : ''))
  }
  const effortLess = deps.effortUnsupported?.() ?? []
  if (effortLess.length > 0) {
    // Support signal for issue #67: the catalog is advisory, so this records the
    // models whose `--effort` this agy build actually refused.
    lines.push('- effort-unsupported (learned from agy refusals): ' + effortLess.join(', '))
  }
  lines.push('- conversation bindings: ' + Object.keys(bindings).length)
  for (const [k, b] of Object.entries(bindings)) {
    lines.push('  - ' + k + ' -> ' + b.conversationId + ' @ ' + new Date(b.updatedAt).toISOString())
  }
  if (deps.accounts !== undefined) {
    // Duplicate Google identities: one quota, one credential slot, two rows.
    try {
      for (const group of findDuplicateEmailGroups(deps.accounts() as never)) {
        lines.push('- duplicate account: ' + group.email + ' -> ' + group.aliases.join(', ') + ' (shares one quota; remove the extra row)')
      }
    } catch {
      // diagnostics must never fail the command
    }
  }
  if (deps.accounts !== undefined) {
    // Why startup was slow, and what the next spawn will still pay.
    try {
      const registry = agyMcpConfigPath('', process.env)
      for (const line of describeStartupCost(registry, deps.accounts() as never)) lines.push(line)
    } catch {
      // diagnostics must never fail the command
    }
  }
  lines.push('- node: ' + process.version + ' — ' + process.platform + ' ' + process.arch)
  lines.push('')
  lines.push('## last stream-json stdout (redacted, tail)')
  lines.push('')
  lines.push('```')
  const recent = deps.recentLines()
  for (const l of recent.slice(-400)) lines.push(redactLine(l))
  lines.push('```')
  lines.push('')
  const dir = join(stateDir(), 'diagnostics')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  // mkdir's mode is ignored when the dir already exists (e.g. created 0755 by an
  // older version); tighten it explicitly so upgrades are not left world-readable.
  try { chmodSync(dir, 0o700) } catch { /* best effort */ }
  const file = join(dir, 'doctor-' + new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14) + '.md')
  // The report is redacted but still diagnostic, owner-only: file 0600 (also
  // chmod after write in case this exact name already existed from an older run).
  writeFileSync(file, lines.join('\n'), { encoding: 'utf8', mode: 0o600 })
  try { chmodSync(file, 0o600) } catch { /* best effort */ }
  return file
}
