// Idempotent allowlist mirror of Antigravity customizations (plugins, skills,
// rules, agents, MCP servers, plugin enablement) from primary HOME into isolated
// pool account HOMEs. Credentials, logs, conversations, and Keychains are NEVER touched.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync } from 'node:fs'
import { lstat, mkdir, readdir, readFile, realpath, rm, stat, utimes } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { writeFileAtomic, writeFileAtomicSync } from '../../common/atomic-write.ts'
import { isInvalidObjectField, readJsonConfigFile, readJsonConfigFileSync, type JsonConfigRead } from '../../common/json-config-file.ts'
import type { EcosystemSyncReport } from '../../common/ecosystem-types.ts'
import type { ManagedAccount } from '../../common/pool-types.ts'
import { isInternalBridgeKey, isInternalHookKey } from './inventory.ts'

const SENSITIVE_NAME_RE = /^(?:\.env(?:\.|$)|antigravity-oauth-token(?:\.bak)?$|\.primary-credential\.json$|id_rsa$|id_ed25519$)|(?:\.pem|\.key)$/i
const SYNC_SUBDIRS = ['plugins', 'skills', 'rules', 'agents'] as const
const CONFIG_ALLOWLIST_FILES = ['plugins.json', 'skills.json', 'GEMINI.md', 'AGENTS.md'] as const
const GEMINI_ROOT_ALLOWLIST_FILES = ['GEMINI.md', 'AGENTS.md'] as const
const SKIP_DIR_NAMES = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache'])
const SKIP_FILE_NAMES = new Set(['.DS_Store', 'Thumbs.db'])
const RACY_MTIME_WINDOW_MS = 2_000

interface StatLike {
  size: number
  mtimeMs: number
  atime: Date
  mtime: Date
  isFile(): boolean
}

function isInsideRoot(target: string, root: string): boolean {
  const t = process.platform === 'win32' ? target.toLowerCase() : target
  const r = process.platform === 'win32' ? root.toLowerCase() : root
  return t === r || t.startsWith(r.endsWith(sep) ? r : r + sep)
}

function resolveAllowlistFileSync(src: string, primaryRealRoot: string): StatLike | null {
  const lst = lstatSync(src)
  if (lst.isFile()) return lst
  if (!lst.isSymbolicLink()) return null
  const real = realpathSync(src)
  if (!isInsideRoot(real, primaryRealRoot) || SENSITIVE_NAME_RE.test(basename(real))) return null
  const targetStat = lstatSync(real)
  return targetStat.isFile() ? targetStat : null
}

async function resolveAllowlistFileAsync(src: string, primaryRealRoot: string): Promise<StatLike | null> {
  const lst = await lstat(src)
  if (lst.isFile()) return lst
  if (!lst.isSymbolicLink()) return null
  const real = await realpath(src)
  if (!isInsideRoot(real, primaryRealRoot) || SENSITIVE_NAME_RE.test(basename(real))) return null
  const targetStat = await lstat(real)
  return targetStat.isFile() ? targetStat : null
}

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

function writeIfChanged(dstFile: string, content: Buffer | string, srcStat?: StatLike, mode = 0o644): boolean {
  if (srcStat) {
    try {
      const dstStat = statSync(dstFile)
      if (canSkipByStat(srcStat, dstStat)) return false
    } catch {
      // missing or unreadable target stat
    }
  }
  const nextBuf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content
  if (existsSync(dstFile)) {
    try {
      if (readFileSync(dstFile).equals(nextBuf)) {
        if (srcStat) {
          try { utimesSync(dstFile, srcStat.atime, srcStat.mtime) } catch { /* best effort */ }
        }
        return false
      }
    } catch {
      // rewrite unreadable target
    }
  }
  mkdirSync(dirname(dstFile), { recursive: true })
  writeFileAtomicSync(dstFile, nextBuf, mode)
  if (srcStat) {
    try { utimesSync(dstFile, srcStat.atime, srcStat.mtime) } catch { /* best effort */ }
  }
  return true
}

async function writeIfChangedAsync(dstFile: string, readContent: () => Promise<Buffer | string>, srcStat?: StatLike, mode = 0o644): Promise<boolean> {
  if (srcStat) {
    try {
      const dstStat = await stat(dstFile)
      if (canSkipByStat(srcStat, dstStat)) return false
    } catch {
      // missing or unreadable target stat
    }
  }
  const raw = await readContent()
  const nextBuf = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : raw
  try {
    if ((await readFile(dstFile)).equals(nextBuf)) {
      if (srcStat) {
        try { await utimes(dstFile, srcStat.atime, srcStat.mtime) } catch { /* best effort */ }
      }
      return false
    }
  } catch {
    // rewrite missing or unreadable target
  }
  await mkdir(dirname(dstFile), { recursive: true })
  await writeFileAtomic(dstFile, nextBuf, mode)
  if (srcStat) {
    try { await utimes(dstFile, srcStat.atime, srcStat.mtime) } catch { /* best effort */ }
  }
  return true
}

function mirrorDirectory(
  srcDir: string,
  dstDir: string,
  primaryRealRoot: string,
  counters: { copied: number; removed: number },
): void {
  mkdirSync(dstDir, { recursive: true })
  const srcEntries = readdirSync(srcDir, { withFileTypes: true })
  const expectedNames = new Set<string>()

  for (const ent of srcEntries) {
    if (SENSITIVE_NAME_RE.test(ent.name)) continue
    const srcPath = join(srcDir, ent.name)
    const dstPath = join(dstDir, ent.name)
    let isDir = ent.isDirectory()
    let isFile = ent.isFile()

    if (ent.isSymbolicLink()) {
      try {
        const real = realpathSync(srcPath)
        if (!isInsideRoot(real, primaryRealRoot)) continue
        const st = lstatSync(real)
        isDir = st.isDirectory()
        isFile = st.isFile()
      } catch {
        continue
      }
    }

    if (isDir) {
      if (SKIP_DIR_NAMES.has(ent.name)) continue
      expectedNames.add(ent.name)
      mirrorDirectory(srcPath, dstPath, primaryRealRoot, counters)
    } else if (isFile) {
      if (SKIP_FILE_NAMES.has(ent.name)) continue
      expectedNames.add(ent.name)
      let srcStat: StatLike | undefined
      try { srcStat = statSync(srcPath) } catch { continue }
      try {
        const dstStat = statSync(dstPath)
        if (canSkipByStat(srcStat, dstStat)) continue
      } catch {
        // target does not exist yet
      }
      if (writeIfChanged(dstPath, readFileSync(srcPath), srcStat)) counters.copied++
    }
  }

  for (const existing of readdirSync(dstDir, { withFileTypes: true })) {
    if (expectedNames.has(existing.name)) continue
    rmSync(join(dstDir, existing.name), { recursive: true, force: true })
    counters.removed++
  }
}

async function mirrorDirectoryAsync(
  srcDir: string,
  dstDir: string,
  primaryRealRoot: string,
  counters: { copied: number; removed: number },
): Promise<void> {
  await mkdir(dstDir, { recursive: true })
  const srcEntries = await readdir(srcDir, { withFileTypes: true })
  const expectedNames = new Set<string>()

  for (const ent of srcEntries) {
    if (SENSITIVE_NAME_RE.test(ent.name)) continue
    const srcPath = join(srcDir, ent.name)
    const dstPath = join(dstDir, ent.name)
    let isDir = ent.isDirectory()
    let isFile = ent.isFile()

    if (ent.isSymbolicLink()) {
      try {
        const real = await realpath(srcPath)
        if (!isInsideRoot(real, primaryRealRoot)) continue
        const st = await lstat(real)
        isDir = st.isDirectory()
        isFile = st.isFile()
      } catch {
        continue
      }
    }

    if (isDir) {
      if (SKIP_DIR_NAMES.has(ent.name)) continue
      expectedNames.add(ent.name)
      await mirrorDirectoryAsync(srcPath, dstPath, primaryRealRoot, counters)
    } else if (isFile) {
      if (SKIP_FILE_NAMES.has(ent.name)) continue
      expectedNames.add(ent.name)
      let srcStat: StatLike | undefined
      try { srcStat = await stat(srcPath) } catch { continue }
      if (await writeIfChangedAsync(dstPath, () => readFile(srcPath), srcStat)) counters.copied++
    }
  }

  for (const existing of await readdir(dstDir, { withFileTypes: true })) {
    if (expectedNames.has(existing.name)) continue
    await rm(join(dstDir, existing.name), { recursive: true, force: true })
    counters.removed++
  }
}

/**
 * Gate one merged-JSON sync file on the three-state reads of both sides
 * (issue #379): a primary or target that exists but is unreadable/unparseable
 * is preserved and reported, never merged as if empty; only a confirmed-
 * missing target is initialised from the primary. The next sync retries.
 */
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

function syncOneAccount(primaryHome: string, primaryRealRoot: string, acc: ManagedAccount): { copied: number; removed: number; warnings: string[] } {
  const primaryConfigDir = join(primaryHome, '.gemini', 'config')
  const targetGeminiDir = join(acc.dir, '.gemini')
  const targetConfigDir = join(targetGeminiDir, 'config')
  mkdirSync(targetConfigDir, { recursive: true })
  const counters = { copied: 0, removed: 0, warnings: [] as string[] }

  for (const sub of SYNC_SUBDIRS) {
    const srcDir = join(primaryConfigDir, sub)
    if (!existsSync(srcDir)) continue
    try {
      if (!lstatSync(srcDir).isDirectory()) continue
    } catch {
      continue
    }
    mirrorDirectory(srcDir, join(targetConfigDir, sub), primaryRealRoot, counters)
  }

  for (const [srcBase, dstBase, list] of [
    [primaryConfigDir, targetConfigDir, CONFIG_ALLOWLIST_FILES],
    [join(primaryHome, '.gemini'), targetGeminiDir, GEMINI_ROOT_ALLOWLIST_FILES],
  ] as const) {
    for (const fname of list) {
      const src = join(srcBase, fname)
      if (!existsSync(src) || SENSITIVE_NAME_RE.test(fname)) continue
      try {
        const st = resolveAllowlistFileSync(src, primaryRealRoot)
        if (st && writeIfChanged(join(dstBase, fname), readFileSync(src), st)) counters.copied++
      } catch {
        // ignore unreadable file
      }
    }
  }

  const mcpOut = mergedJsonOut('mcp_config.json', readJsonConfigFileSync(join(primaryConfigDir, 'mcp_config.json')), readJsonConfigFileSync(join(targetConfigDir, 'mcp_config.json')), counters.warnings, buildMergedMcpJson, mcpShapeInvalid)
  if (mcpOut !== null && writeIfChanged(join(targetConfigDir, 'mcp_config.json'), mcpOut)) counters.copied++
  const hooksOut = mergedJsonOut('hooks.json', readJsonConfigFileSync(join(primaryConfigDir, 'hooks.json')), readJsonConfigFileSync(join(targetConfigDir, 'hooks.json')), counters.warnings, buildMergedHooksJson)
  if (hooksOut !== null && writeIfChanged(join(targetConfigDir, 'hooks.json'), hooksOut)) counters.copied++
  const cfgOut = mergedJsonOut('config.json', readJsonConfigFileSync(join(primaryConfigDir, 'config.json')), readJsonConfigFileSync(join(targetConfigDir, 'config.json')), counters.warnings, buildMergedPluginsJson, pluginsShapeInvalid)
  if (cfgOut !== null && writeIfChanged(join(targetConfigDir, 'config.json'), cfgOut)) counters.copied++
  const globalAgentsSkills = join(primaryHome, '.agents', 'skills')
  if (existsSync(globalAgentsSkills)) {
    try {
      const st = lstatSync(globalAgentsSkills)
      const isAllowedDir = st.isDirectory()
        || (st.isSymbolicLink() && isInsideRoot(realpathSync(globalAgentsSkills), primaryRealRoot) && statSync(globalAgentsSkills).isDirectory())
      if (isAllowedDir) {
        mirrorDirectory(globalAgentsSkills, join(acc.dir, '.agents', 'skills'), primaryRealRoot, counters)
      }
    } catch {
      // ignore unreadable .agents/skills
    }
  }
  return counters
}

async function syncOneAccountAsync(primaryHome: string, primaryRealRoot: string, acc: ManagedAccount): Promise<{ copied: number; removed: number; warnings: string[] }> {
  const primaryConfigDir = join(primaryHome, '.gemini', 'config')
  const targetGeminiDir = join(acc.dir, '.gemini')
  const targetConfigDir = join(targetGeminiDir, 'config')
  await mkdir(targetConfigDir, { recursive: true })
  const counters = { copied: 0, removed: 0, warnings: [] as string[] }

  for (const sub of SYNC_SUBDIRS) {
    const srcDir = join(primaryConfigDir, sub)
    try {
      if (!(await lstat(srcDir)).isDirectory()) continue
    } catch {
      continue
    }
    await mirrorDirectoryAsync(srcDir, join(targetConfigDir, sub), primaryRealRoot, counters)
  }

  for (const [srcBase, dstBase, list] of [
    [primaryConfigDir, targetConfigDir, CONFIG_ALLOWLIST_FILES],
    [join(primaryHome, '.gemini'), targetGeminiDir, GEMINI_ROOT_ALLOWLIST_FILES],
  ] as const) {
    for (const fname of list) {
      if (SENSITIVE_NAME_RE.test(fname)) continue
      const src = join(srcBase, fname)
      try {
        const st = await resolveAllowlistFileAsync(src, primaryRealRoot)
        if (st && await writeIfChangedAsync(join(dstBase, fname), () => readFile(src), st)) counters.copied++
      } catch {
        // ignore missing or unreadable file
      }
    }
  }

  const mcpOut = mergedJsonOut('mcp_config.json', await readJsonConfigFile(join(primaryConfigDir, 'mcp_config.json')), await readJsonConfigFile(join(targetConfigDir, 'mcp_config.json')), counters.warnings, buildMergedMcpJson, mcpShapeInvalid)
  if (mcpOut !== null && await writeIfChangedAsync(join(targetConfigDir, 'mcp_config.json'), async () => mcpOut)) counters.copied++
  const hooksOut = mergedJsonOut('hooks.json', await readJsonConfigFile(join(primaryConfigDir, 'hooks.json')), await readJsonConfigFile(join(targetConfigDir, 'hooks.json')), counters.warnings, buildMergedHooksJson)
  if (hooksOut !== null && await writeIfChangedAsync(join(targetConfigDir, 'hooks.json'), async () => hooksOut)) counters.copied++
  const cfgOut = mergedJsonOut('config.json', await readJsonConfigFile(join(primaryConfigDir, 'config.json')), await readJsonConfigFile(join(targetConfigDir, 'config.json')), counters.warnings, buildMergedPluginsJson, pluginsShapeInvalid)
  if (cfgOut !== null && await writeIfChangedAsync(join(targetConfigDir, 'config.json'), async () => cfgOut)) counters.copied++
  const globalAgentsSkills = join(primaryHome, '.agents', 'skills')
  try {
    const st = await lstat(globalAgentsSkills)
    const isAllowedDir = st.isDirectory()
      || (st.isSymbolicLink() && isInsideRoot(await realpath(globalAgentsSkills), primaryRealRoot) && (await stat(globalAgentsSkills)).isDirectory())
    if (isAllowedDir) {
      await mirrorDirectoryAsync(globalAgentsSkills, join(acc.dir, '.agents', 'skills'), primaryRealRoot, counters)
    }
  } catch {
    // missing or unreadable .agents/skills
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
  let primaryRealRoot = primaryResolved
  try {
    primaryRealRoot = realpathSync(primaryResolved)
  } catch {
    // primaryHome may not exist in test mocks
  }
  const hasPrimaryConfig =
    existsSync(join(primaryHome, '.gemini', 'config'))
    || existsSync(join(primaryHome, '.agents', 'skills'))
    || GEMINI_ROOT_ALLOWLIST_FILES.some((f) => existsSync(join(primaryHome, '.gemini', f)))

  for (const acc of accounts) {
    if (!acc.dir || acc.systemHome || resolve(acc.dir) === primaryResolved || !hasPrimaryConfig) {
      skippedAccounts.push(acc.id)
      continue
    }
    try {
      const c = syncOneAccount(primaryHome, primaryRealRoot, acc)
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
  let primaryRealRoot = primaryResolved
  try {
    primaryRealRoot = await realpath(primaryResolved)
  } catch {
    // primaryHome may not exist in test mocks
  }
  let hasPrimaryConfig = false
  const primaryRoots = [
    join(primaryHome, '.gemini', 'config'),
    join(primaryHome, '.agents', 'skills'),
    ...GEMINI_ROOT_ALLOWLIST_FILES.map((f) => join(primaryHome, '.gemini', f)),
  ]
  for (const dir of primaryRoots) {
    try {
      await lstat(dir)
      hasPrimaryConfig = true
      break
    } catch {
      // try next root
    }
  }

  for (const acc of accounts) {
    if (!acc.dir || acc.systemHome || resolve(acc.dir) === primaryResolved || !hasPrimaryConfig) {
      skippedAccounts.push(acc.id)
      continue
    }
    try {
      const c = await syncOneAccountAsync(primaryHome, primaryRealRoot, acc)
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
