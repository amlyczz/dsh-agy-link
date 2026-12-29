// Idempotent allowlist mirror of Antigravity customizations (plugins, skills,
// rules, agents, MCP servers, plugin enablement) from primary HOME into isolated
// pool account HOMEs. Credentials, logs, conversations, and Keychains are NEVER touched.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, stat, utimes } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { writeFileAtomic, writeFileAtomicSync } from '../../common/atomic-write.ts'
import { isInvalidObjectField, readJsonConfigFile, readJsonConfigFileSync, type JsonConfigRead } from '../../common/json-config-file.ts'
import type { EcosystemSyncReport } from '../../common/ecosystem-types.ts'
import type { ManagedAccount } from '../../common/pool-types.ts'
import { isInternalBridgeKey, isInternalHookKey } from './inventory.ts'
import {
  readPrimaryEcosystemSnapshot,
  readPrimaryEcosystemSnapshotAsync,
  type DirSnapshot,
  type PrimaryEcosystemSnapshot,
  type StatLike,
} from './snapshot.ts'

const RACY_MTIME_WINDOW_MS = 2_000

function canSkipByStat(srcStat: StatLike, dstStat: StatLike | null, now = Date.now()): boolean {
  return (
    dstStat !== null &&
    dstStat.isFile() &&
    dstStat.size === srcStat.size &&
    Math.abs(dstStat.mtimeMs - srcStat.mtimeMs) < 1 &&
    now - srcStat.mtimeMs > RACY_MTIME_WINDOW_MS
  )
}

function buildMergedMcpJson(primaryObj: Record<string, unknown> | null, targetObj: Record<string, unknown> | null): string | null {
  if (!primaryObj) return null
  const primaryServers =
    primaryObj.mcpServers && typeof primaryObj.mcpServers === 'object' && !Array.isArray(primaryObj.mcpServers)
      ? (primaryObj.mcpServers as Record<string, unknown>)
      : {}
  const target = targetObj ?? {}
  const targetServers =
    target.mcpServers && typeof target.mcpServers === 'object' && !Array.isArray(target.mcpServers)
      ? (target.mcpServers as Record<string, unknown>)
      : {}
  const nextServers: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(primaryServers)) {
    if (!isInternalBridgeKey(k)) nextServers[k] = v
  }
  for (const [k, v] of Object.entries(targetServers)) {
    if (isInternalBridgeKey(k)) nextServers[k] = v
  }
  return JSON.stringify({ ...target, mcpServers: nextServers }, null, 2)
}

function buildMergedPluginsJson(primaryObj: Record<string, unknown> | null, targetObj: Record<string, unknown> | null): string | null {
  if (!primaryObj || !primaryObj.plugins || typeof primaryObj.plugins !== 'object' || Array.isArray(primaryObj.plugins)) {
    return null
  }
  return JSON.stringify({ ...(targetObj ?? {}), plugins: primaryObj.plugins }, null, 2)
}

function buildMergedHooksJson(primaryObj: Record<string, unknown> | null, targetObj: Record<string, unknown> | null): string | null {
  if (!primaryObj) return null
  const nextHooks: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(primaryObj)) {
    if (!isInternalHookKey(k)) nextHooks[k] = v
  }
  if (targetObj) {
    for (const [k, v] of Object.entries(targetObj)) {
      if (isInternalHookKey(k)) nextHooks[k] = v
    }
  }
  if (Object.keys(nextHooks).length === 0 && targetObj === null) return null
  return JSON.stringify(nextHooks, null, 2) + '\n'
}

function tryStatSync(filePath: string): StatLike | null {
  try {
    return statSync(filePath)
  } catch {
    return null
  }
}

async function tryStat(filePath: string): Promise<StatLike | null> {
  try {
    return await stat(filePath)
  } catch {
    return null
  }
}

function tryReadFileSync(filePath: string): Buffer | null {
  try {
    return readFileSync(filePath)
  } catch {
    return null
  }
}

async function tryReadFile(filePath: string): Promise<Buffer | null> {
  try {
    return await readFile(filePath)
  } catch {
    return null
  }
}

function tryUtimesSync(filePath: string, atime: Date | number, mtime: Date | number): boolean {
  try {
    utimesSync(filePath, atime, mtime)
    return true
  } catch {
    return false
  }
}

async function tryUtimes(filePath: string, atime: Date | number, mtime: Date | number): Promise<boolean> {
  try {
    await utimes(filePath, atime, mtime)
    return true
  } catch {
    return false
  }
}

function writeIfChanged(dstFile: string, content: Buffer | string, srcStat?: StatLike, mode = 0o644): boolean {
  if (srcStat && canSkipByStat(srcStat, tryStatSync(dstFile))) return false
  const nextBuf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content
  if (existsSync(dstFile) && tryReadFileSync(dstFile)?.equals(nextBuf)) {
    if (srcStat) tryUtimesSync(dstFile, srcStat.atime, srcStat.mtime)
    return false
  }
  mkdirSync(dirname(dstFile), { recursive: true })
  writeFileAtomicSync(dstFile, nextBuf, mode)
  if (srcStat) tryUtimesSync(dstFile, srcStat.atime, srcStat.mtime)
  return true
}

async function writeIfChangedAsync(dstFile: string, readContent: () => Promise<Buffer | string>, srcStat?: StatLike, mode = 0o644): Promise<boolean> {
  if (srcStat && canSkipByStat(srcStat, await tryStat(dstFile))) return false
  const raw = await readContent()
  const nextBuf = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : raw
  if ((await tryReadFile(dstFile))?.equals(nextBuf)) {
    if (srcStat) await tryUtimes(dstFile, srcStat.atime, srcStat.mtime)
    return false
  }
  await mkdir(dirname(dstFile), { recursive: true })
  await writeFileAtomic(dstFile, nextBuf, mode)
  if (srcStat) await tryUtimes(dstFile, srcStat.atime, srcStat.mtime)
  return true
}

function mirrorSnapshotDir(tree: DirSnapshot, dstDir: string, counters: { copied: number; removed: number }): void {
  mkdirSync(dstDir, { recursive: true })
  const expectedNames = new Set<string>()
  for (const ent of tree.entries) {
    expectedNames.add(ent.name)
    const dstPath = join(dstDir, ent.name)
    if (ent.kind === 'dir') {
      mirrorSnapshotDir(ent.tree, dstPath, counters)
      continue
    }
    if (canSkipByStat(ent.stat, tryStatSync(dstPath))) continue
    const data = tryReadFileSync(ent.srcPath)
    if (data !== null && writeIfChanged(dstPath, data, ent.stat)) counters.copied++
  }
  for (const existing of readdirSync(dstDir, { withFileTypes: true })) {
    if (expectedNames.has(existing.name)) continue
    rmSync(join(dstDir, existing.name), { recursive: true, force: true })
    counters.removed++
  }
}

async function mirrorSnapshotDirAsync(tree: DirSnapshot, dstDir: string, counters: { copied: number; removed: number }): Promise<void> {
  await mkdir(dstDir, { recursive: true })
  const expectedNames = new Set<string>()
  for (const ent of tree.entries) {
    expectedNames.add(ent.name)
    const dstPath = join(dstDir, ent.name)
    if (ent.kind === 'dir') {
      await mirrorSnapshotDirAsync(ent.tree, dstPath, counters)
      continue
    }
    try {
      if (await writeIfChangedAsync(dstPath, () => readFile(ent.srcPath), ent.stat)) counters.copied++
    } catch {
      continue
    }
  }
  for (const existing of await readdir(dstDir, { withFileTypes: true })) {
    if (expectedNames.has(existing.name)) continue
    await rm(join(dstDir, existing.name), { recursive: true, force: true })
    counters.removed++
  }
}

function mergedJsonOut(
  label: string,
  primary: JsonConfigRead,
  target: JsonConfigRead,
  warnings: string[],
  build: (primaryDoc: Record<string, unknown>, targetDoc: Record<string, unknown> | null) => string | null,
  invalidReason?: (primaryDoc: Record<string, unknown>, targetDoc: Record<string, unknown> | null) => string | null,
): string | null {
  if (primary.status === 'missing') return null
  if (primary.status === 'unreadable') {
    warnings.push(`preserving target ${label}: primary ${label} is unreadable (${primary.reason}); skipping this file, will retry on next sync`)
    return null
  }
  if (target.status === 'unreadable') {
    warnings.push(`preserving existing target ${label} (${target.reason}); skipping this file, will retry on next sync`)
    return null
  }
  const targetDoc = target.status === 'ok' ? target.doc : null
  const invalid = invalidReason?.(primary.doc, targetDoc)
  if (invalid) {
    warnings.push(`preserving existing target ${label} (${invalid}); skipping this file, will retry on next sync`)
    return null
  }
  return build(primary.doc, targetDoc)
}

function mcpShapeInvalid(primaryDoc: Record<string, unknown>, targetDoc: Record<string, unknown> | null): string | null {
  if (isInvalidObjectField(primaryDoc.mcpServers)) return 'primary mcpServers is not an object'
  if (targetDoc !== null && isInvalidObjectField(targetDoc.mcpServers)) return 'target mcpServers is not an object'
  return null
}

function pluginsShapeInvalid(primaryDoc: Record<string, unknown>): string | null {
  return isInvalidObjectField(primaryDoc.plugins) ? 'primary plugins is not an object' : null
}

function syncOneAccount(snap: PrimaryEcosystemSnapshot, acc: ManagedAccount): { copied: number; removed: number; warnings: string[] } {
  const targetGeminiDir = join(acc.dir, '.gemini')
  const targetConfigDir = join(targetGeminiDir, 'config')
  mkdirSync(targetConfigDir, { recursive: true })
  const counters = { copied: 0, removed: 0, warnings: [] as string[] }

  for (const { sub, tree } of snap.subdirs) {
    mirrorSnapshotDir(tree, join(targetConfigDir, sub), counters)
  }
  for (const f of snap.allowlistFiles) {
    const dst = join(f.dstKind === 'config' ? targetConfigDir : targetGeminiDir, f.name)
    const data = tryReadFileSync(f.srcPath)
    if (data !== null && writeIfChanged(dst, data, f.stat)) counters.copied++
  }
  const mcpOut = mergedJsonOut('mcp_config.json', snap.mcpJson, readJsonConfigFileSync(join(targetConfigDir, 'mcp_config.json')), counters.warnings, buildMergedMcpJson, mcpShapeInvalid)
  if (mcpOut !== null && writeIfChanged(join(targetConfigDir, 'mcp_config.json'), mcpOut)) counters.copied++
  const hooksOut = mergedJsonOut('hooks.json', snap.hooksJson, readJsonConfigFileSync(join(targetConfigDir, 'hooks.json')), counters.warnings, buildMergedHooksJson)
  if (hooksOut !== null && writeIfChanged(join(targetConfigDir, 'hooks.json'), hooksOut)) counters.copied++
  const cfgOut = mergedJsonOut('config.json', snap.configJson, readJsonConfigFileSync(join(targetConfigDir, 'config.json')), counters.warnings, buildMergedPluginsJson, pluginsShapeInvalid)
  if (cfgOut !== null && writeIfChanged(join(targetConfigDir, 'config.json'), cfgOut)) counters.copied++
  if (snap.globalAgentsSkills) {
    mirrorSnapshotDir(snap.globalAgentsSkills, join(acc.dir, '.agents', 'skills'), counters)
  }
  return counters
}

async function syncOneAccountAsync(snap: PrimaryEcosystemSnapshot, acc: ManagedAccount): Promise<{ copied: number; removed: number; warnings: string[] }> {
  const targetGeminiDir = join(acc.dir, '.gemini')
  const targetConfigDir = join(targetGeminiDir, 'config')
  await mkdir(targetConfigDir, { recursive: true })
  const counters = { copied: 0, removed: 0, warnings: [] as string[] }

  for (const { sub, tree } of snap.subdirs) {
    await mirrorSnapshotDirAsync(tree, join(targetConfigDir, sub), counters)
  }
  for (const f of snap.allowlistFiles) {
    const dst = join(f.dstKind === 'config' ? targetConfigDir : targetGeminiDir, f.name)
    try {
      if (await writeIfChangedAsync(dst, () => readFile(f.srcPath), f.stat)) counters.copied++
    } catch {
      continue
    }
  }
  const [targetMcp, targetHooks, targetCfg] = await Promise.all([
    readJsonConfigFile(join(targetConfigDir, 'mcp_config.json')),
    readJsonConfigFile(join(targetConfigDir, 'hooks.json')),
    readJsonConfigFile(join(targetConfigDir, 'config.json')),
  ])
  const mcpOut = mergedJsonOut('mcp_config.json', snap.mcpJson, targetMcp, counters.warnings, buildMergedMcpJson, mcpShapeInvalid)
  if (mcpOut !== null && await writeIfChangedAsync(join(targetConfigDir, 'mcp_config.json'), async () => mcpOut)) counters.copied++
  const hooksOut = mergedJsonOut('hooks.json', snap.hooksJson, targetHooks, counters.warnings, buildMergedHooksJson)
  if (hooksOut !== null && await writeIfChangedAsync(join(targetConfigDir, 'hooks.json'), async () => hooksOut)) counters.copied++
  const cfgOut = mergedJsonOut('config.json', snap.configJson, targetCfg, counters.warnings, buildMergedPluginsJson, pluginsShapeInvalid)
  if (cfgOut !== null && await writeIfChangedAsync(join(targetConfigDir, 'config.json'), async () => cfgOut)) counters.copied++
  if (snap.globalAgentsSkills) {
    await mirrorSnapshotDirAsync(snap.globalAgentsSkills, join(acc.dir, '.agents', 'skills'), counters)
  }
  return counters
}

export function syncEcosystemToPool(opts: {
  primaryHome: string
  accounts: readonly ManagedAccount[]
  log?: (msg: string) => void
}): EcosystemSyncReport {
  const { primaryHome, accounts, log } = opts
  const syncedAccounts: string[] = []
  const skippedAccounts: string[] = []
  const errors: Array<{ accountId: string; error: string }> = []
  let copiedFiles = 0
  let removedFiles = 0

  const primaryResolved = resolve(primaryHome)
  const hasEligible = accounts.some((acc) => acc.dir && !acc.systemHome && resolve(acc.dir) !== primaryResolved)
  const snap = hasEligible ? readPrimaryEcosystemSnapshot(primaryHome) : null

  for (const acc of accounts) {
    if (!acc.dir || acc.systemHome || resolve(acc.dir) === primaryResolved || !snap?.hasPrimaryConfig) {
      skippedAccounts.push(acc.id)
      continue
    }
    try {
      const c = syncOneAccount(snap, acc)
      for (const warning of c.warnings) {
        errors.push({ accountId: acc.id, error: warning })
        log?.(`ecosystem sync ${acc.id}: ${warning}`)
      }
      copiedFiles += c.copied
      removedFiles += c.removed
      syncedAccounts.push(acc.id)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      errors.push({ accountId: acc.id, error: message })
      log?.(`ecosystem sync failed for ${acc.id}: ${message}`)
    }
  }

  return { primaryHome, syncedAccounts, skippedAccounts, copiedFiles, removedFiles, errors, syncedAt: Date.now() }
}

/** Asynchronous variant of {@link syncEcosystemToPool} for non-blocking background maintenance. */
export async function syncEcosystemToPoolAsync(opts: {
  primaryHome: string
  accounts: readonly ManagedAccount[]
  log?: (msg: string) => void
}): Promise<EcosystemSyncReport> {
  const { primaryHome, accounts, log } = opts
  const syncedAccounts: string[] = []
  const skippedAccounts: string[] = []
  const errors: Array<{ accountId: string; error: string }> = []
  let copiedFiles = 0
  let removedFiles = 0

  const primaryResolved = resolve(primaryHome)
  const hasEligible = accounts.some((acc) => acc.dir && !acc.systemHome && resolve(acc.dir) !== primaryResolved)
  const snap = hasEligible ? await readPrimaryEcosystemSnapshotAsync(primaryHome) : null

  for (const acc of accounts) {
    if (!acc.dir || acc.systemHome || resolve(acc.dir) === primaryResolved || !snap?.hasPrimaryConfig) {
      skippedAccounts.push(acc.id)
      continue
    }
    try {
      const c = await syncOneAccountAsync(snap, acc)
      for (const warning of c.warnings) {
        errors.push({ accountId: acc.id, error: warning })
        log?.(`ecosystem sync ${acc.id}: ${warning}`)
      }
      copiedFiles += c.copied
      removedFiles += c.removed
      syncedAccounts.push(acc.id)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      errors.push({ accountId: acc.id, error: message })
      log?.(`ecosystem sync failed for ${acc.id}: ${message}`)
    }
  }

  return { primaryHome, syncedAccounts, skippedAccounts, copiedFiles, removedFiles, errors, syncedAt: Date.now() }
}
