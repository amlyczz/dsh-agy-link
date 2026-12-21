// Boot-time hygiene for the account pool, moved verbatim out of apply().
// Covers stale staging/log cleanup, per-account login keychains (macOS) and the
// process-global credential slot (Windows). Keeps index.ts a thin root.
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { writeFileAtomicSync } from '../common/atomic-write.ts'
import { macFileAuthOnly } from '../common/config.ts'
import { detectSystemProxy } from './wincred.ts'
import { resolveAccountPlanTier } from '../common/plan-tier.ts'
import { isStaleAccountCatalog } from '../domain/models/catalog-merge.ts'
import { findDuplicateEmailGroups } from '../common/account-duplicates.ts'
import {
  ensureIsolatedKeychain,
  purgeStaleIsolatedKeychain,
  quarantineIsolatedKeychain,
  repairMacSystemKeychain,
} from './runner.ts'
import { unwrapGoKeyringPayload } from '../runtime/agy/keychain.ts'
import { resolvePrimaryCredential, findDuplicateCredentialIdentities } from './credential-slot.ts'
import { hasRefreshToken, readAccountCredential, saveCredentialBackup } from './credential-backup.ts'
import type { HostServices } from './services.ts'

/**
 * On macOS, agy uses go-keyring which stores OAuth credentials inside the
 * account's isolated keychain (acc.dir/Library/Keychains/login.keychain-db) rather
 * than writing a file to ~/.gemini/antigravity-cli/antigravity-oauth-token.
 * When the disk token file is absent, recover it from the keychain so the account
 * is not falsely quarantined as auth_required.
 */
export function restoreTokenFromMacKeychain(
  accDir: string,
  tokenFile: string,
  log?: (msg: string) => void,
  run: (file: string, args: readonly string[], env: NodeJS.ProcessEnv) => string = (file, args, env) =>
    execFileSync(file, args, { encoding: 'utf8', env, timeout: 3000, windowsHide: true }),
): string | null {
  if (process.platform !== 'darwin' || macFileAuthOnly()) return null
  const candidates = [
    join(accDir, 'Library', 'Keychains', 'login.keychain-db'),
    join(accDir, 'Library', 'Keychains', 'login.keychain'),
  ]
  const targetKc = candidates.find((p) => existsSync(p))
  if (!targetKc) return null
  const env = { ...process.env, HOME: accDir }
  try {
    run('security', ['unlock-keychain', '-p', '', targetKc], env)
    const raw = run('security', ['find-generic-password', '-s', 'gemini', '-a', 'antigravity', '-w', targetKc], env).trim()
    if (!raw) return null
    const jsonStr = unwrapGoKeyringPayload(raw)
    if (!hasRefreshToken(jsonStr)) return null
    writeFileAtomicSync(tokenFile, jsonStr, 0o600)
    saveCredentialBackup(tokenFile, jsonStr)
    log?.(`[agy-link] restored account credential from macOS isolated keychain for ${accDir}`)
    return jsonStr
  } catch {
    return null
  }
}

export function runBootHygiene(services: HostServices): void {
  const { pool, store, log, getConfig } = services
  try {
    const validAccIds = new Set(pool.getAccounts().map((a) => a.id))
    store.cleanupStaleAccounts(validAccIds)
    const pruned = store.pruneStaleBindings()
    if (pruned > 0) log('pruned ' + pruned + ' expired session binding(s)')
  } catch {
    // best-effort hygiene
  }
  // Heal a stale plan-tier badge: an account whose quota shows a 5-hour window
  // is not Free, and one with no Argon evidence at all is not Ultra. Cheap and
  // pure (no spawn), so it belongs on the load path — the badge must be right on
  // the very first render, not after a quota refresh.
  try {
    let healed = 0
    let invalidatedCats = 0
    const batch = <T>(fn: () => T): T => (pool.batch ? pool.batch(fn) : fn())
    batch(() => {
      pool.pruneStarterResidue?.()
      for (const acc of pool.getAccounts()) {
        const resolved = resolveAccountPlanTier(acc)
        if (resolved !== undefined && resolved !== acc.planTier) {
          pool.setAccountPlanTier(acc.id, resolved)
          healed++
        }
        const latest = pool.getAccount(acc.id) ?? acc
        if (isStaleAccountCatalog(latest, services.catalog?.getAccountCatalog?.(acc.id))) {
          if (services.catalog?.invalidateAccount?.(acc.id)) invalidatedCats++
        }
      }
      pool.pruneStarterResidue?.()
    })
    if (healed > 0) log('corrected ' + healed + ' stale plan-tier badge(s)')
    if (invalidatedCats > 0) log('invalidated ' + invalidatedCats + ' stale per-account model catalog(s)')
  } catch {
    // best-effort
  }
  // The same Google account can be present twice (primary + isolated copy): both
  // share one quota and one credential identity, so the pool over-reports capacity.
  try {
    for (const group of findDuplicateEmailGroups(pool.getAccounts())) {
      log('WARNING: the same Google account is in the pool more than once (' + group.email + '): ' + group.aliases.join(', ') + ' — remove the extra row')
    }
  } catch {
    // best-effort
  }
  // Staging/log sweeps and the ecosystem mirror are NOT done here: on a pool of
  // 8 accounts they are hundreds of file stats plus a full copy into every
  // isolated home, all before the first frame. scheduleBootMaintenance() runs
  // them once, deferred (see boot-maintenance.ts).
  // Provision per-account login keychains for isolated pool homes (macOS):
  // without one, agy's keyring save pops the system "create login keychain"
  // password dialog on every token refresh. Idempotent; pre-existing homes
  // from older versions are covered here too.
  if (process.platform === 'darwin') {
    try {
      const repaired = repairMacSystemKeychain()
      if (repaired) log('repaired macOS system keychain settings (restored real login keychain)')
    } catch {
      // ignore
    }
  }
  let kcProvisioned = 0
  let kcQuarantined = 0
  for (const acc of pool.getAccounts()) {
    if (acc.dir && !acc.systemHome) {
      if (quarantineIsolatedKeychain(acc.dir)) kcQuarantined++
      purgeStaleIsolatedKeychain(acc.dir)
      if (ensureIsolatedKeychain(acc.dir)) kcProvisioned++
      const tokenFile = join(acc.dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
      let token = readAccountCredential(tokenFile, log)
      if (!token && process.platform === 'darwin') {
        token = restoreTokenFromMacKeychain(acc.dir, tokenFile, log)
      }
      if (!token && !acc.authRequired) {
        pool.markAuthRequired?.(acc.id, 'credential file is missing or corrupted')
        log(`account ${acc.alias || acc.id} has no valid credential file; marked as auth_required`)
      } else if (token && acc.authRequired && (acc.authError?.includes('credential file') || acc.authError?.includes('stored credential'))) {
        pool.clearAuthRequired?.(acc.id)
        log(`account ${acc.alias || acc.id} credential restored; cleared auth_required flag`)
      }
    }
  }
  if (kcQuarantined > 0) log('quarantined legacy isolated keychain(s) for ' + kcQuarantined + ' pool account(s) (macFileAuthOnly)')
  if (kcProvisioned > 0) log('provisioned isolated keychains for ' + kcProvisioned + ' pool account(s)')
  // Windows shares ONE process-global credential slot across every agy
  // process. Establish the durable, identity-verified primary credential that
  // the slot is handed back to, and report pool corruption loudly instead of
  // silently reporting the wrong account's quota.
  if (process.platform === 'win32') {
    if (pool.getAccounts().some((a) => a.systemHome || a.id === 'acc_primary')) {
      void resolvePrimaryCredential(pool, {
        baseDir: pool.dir,
        log,
        proxyUrl: getConfig().proxyUrl || detectSystemProxy(),
        respectExternalSignIn: getConfig().respectExternalSignIn,
      })
        .then((cred) => {
          if (cred) log('primary credential verified' + (cred.email ? ' <' + cred.email + '>' : ''))
        })
        .catch(() => undefined)
    }
    for (const dupe of findDuplicateCredentialIdentities(pool.getAccounts(), homedir())) {
      log(
        'WARNING: accounts share one credential identity (their login was overwritten — sign in again): ' +
          dupe.locations.join(', '),
      )
    }
  }
}
