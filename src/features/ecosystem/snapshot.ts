// Single-pass snapshot of the primary HOME ecosystem directory tree and merged
// JSON configs so `syncEcosystemToPool` / `syncEcosystemToPoolAsync` walk and
// parse the primary side once per pass instead of once per isolated account.
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { lstat, readdir, realpath, stat } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { readJsonConfigFile, readJsonConfigFileSync, type JsonConfigRead } from '../../common/json-config-file.ts'

export const SENSITIVE_NAME_RE = /^(?:\.env(?:\.|$)|antigravity-oauth-token(?:\.bak)?$|\.primary-credential\.json$|id_rsa$|id_ed25519$)|(?:\.pem|\.key)$/i
export const SYNC_SUBDIRS = ['plugins', 'skills', 'rules', 'agents'] as const
export const CONFIG_ALLOWLIST_FILES = ['plugins.json', 'skills.json', 'GEMINI.md', 'AGENTS.md'] as const
export const GEMINI_ROOT_ALLOWLIST_FILES = ['GEMINI.md', 'AGENTS.md'] as const
export const SKIP_DIR_NAMES = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache'])
export const SKIP_FILE_NAMES = new Set(['.DS_Store', 'Thumbs.db'])

export interface StatLike {
  size: number
  mtimeMs: number
  atime: Date
  mtime: Date
  isFile(): boolean
}

export type DirEntrySnapshot =
  | { kind: 'dir'; name: string; tree: DirSnapshot }
  | { kind: 'file'; name: string; srcPath: string; stat: StatLike }

export interface DirSnapshot {
  entries: DirEntrySnapshot[]
}

export interface AllowlistFileSnapshot {
  dstKind: 'config' | 'gemini'
  name: string
  srcPath: string
  stat: StatLike
}

export interface PrimaryEcosystemSnapshot {
  primaryResolved: string
  primaryRealRoot: string
  hasPrimaryConfig: boolean
  subdirs: Array<{ sub: (typeof SYNC_SUBDIRS)[number]; tree: DirSnapshot }>
  allowlistFiles: AllowlistFileSnapshot[]
  mcpJson: JsonConfigRead
  hooksJson: JsonConfigRead
  configJson: JsonConfigRead
  globalAgentsSkills: DirSnapshot | null
}

function isInsideRoot(target: string, root: string): boolean {
  const t = process.platform === 'win32' ? target.toLowerCase() : target
  const r = process.platform === 'win32' ? root.toLowerCase() : root
  return t === r || t.startsWith(r.endsWith(sep) ? r : r + sep)
}

function scanDirSync(srcDir: string, primaryRealRoot: string): DirSnapshot {
  const entries: DirEntrySnapshot[] = []
  for (const ent of readdirSync(srcDir, { withFileTypes: true })) {
    if (SENSITIVE_NAME_RE.test(ent.name)) continue
    const srcPath = join(srcDir, ent.name)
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
      entries.push({ kind: 'dir', name: ent.name, tree: scanDirSync(srcPath, primaryRealRoot) })
    } else if (isFile) {
      if (SKIP_FILE_NAMES.has(ent.name)) continue
      try {
        entries.push({ kind: 'file', name: ent.name, srcPath, stat: statSync(srcPath) })
      } catch {
        continue
      }
    }
  }
  return { entries }
}

async function scanDirAsync(srcDir: string, primaryRealRoot: string): Promise<DirSnapshot> {
  const entries: DirEntrySnapshot[] = []
  for (const ent of await readdir(srcDir, { withFileTypes: true })) {
    if (SENSITIVE_NAME_RE.test(ent.name)) continue
    const srcPath = join(srcDir, ent.name)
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
      entries.push({ kind: 'dir', name: ent.name, tree: await scanDirAsync(srcPath, primaryRealRoot) })
    } else if (isFile) {
      if (SKIP_FILE_NAMES.has(ent.name)) continue
      try {
        entries.push({ kind: 'file', name: ent.name, srcPath, stat: await stat(srcPath) })
      } catch {
        continue
      }
    }
  }
  return { entries }
}

export function readPrimaryEcosystemSnapshot(primaryHome: string): PrimaryEcosystemSnapshot {
  const primaryResolved = resolve(primaryHome)
  let primaryRealRoot = primaryResolved
  try {
    primaryRealRoot = realpathSync(primaryResolved)
  } catch {
    primaryRealRoot = primaryResolved
  }
  const primaryConfigDir = join(primaryHome, '.gemini', 'config')
  const primaryGeminiDir = join(primaryHome, '.gemini')
  const globalAgentsSkillsPath = join(primaryHome, '.agents', 'skills')
  const hasPrimaryConfig =
    existsSync(primaryConfigDir)
    || existsSync(globalAgentsSkillsPath)
    || GEMINI_ROOT_ALLOWLIST_FILES.some((f) => existsSync(join(primaryGeminiDir, f)))
  const subdirs: PrimaryEcosystemSnapshot['subdirs'] = []
  const allowlistFiles: AllowlistFileSnapshot[] = []
  let globalAgentsSkills: DirSnapshot | null = null
  if (!hasPrimaryConfig) {
    return {
      primaryResolved, primaryRealRoot, hasPrimaryConfig, subdirs, allowlistFiles,
      mcpJson: { status: 'missing' }, hooksJson: { status: 'missing' }, configJson: { status: 'missing' },
      globalAgentsSkills,
    }
  }
  for (const sub of SYNC_SUBDIRS) {
    const srcDir = join(primaryConfigDir, sub)
    if (!existsSync(srcDir)) continue
    try {
      if (lstatSync(srcDir).isDirectory()) subdirs.push({ sub, tree: scanDirSync(srcDir, primaryRealRoot) })
    } catch {
      continue
    }
  }
  for (const [dstKind, srcBase, list] of [
    ['config', primaryConfigDir, CONFIG_ALLOWLIST_FILES],
    ['gemini', primaryGeminiDir, GEMINI_ROOT_ALLOWLIST_FILES],
  ] as const) {
    for (const name of list) {
      const srcPath = join(srcBase, name)
      if (!existsSync(srcPath) || SENSITIVE_NAME_RE.test(name)) continue
      try {
        const st = lstatSync(srcPath)
        if (st.isFile()) allowlistFiles.push({ dstKind, name, srcPath, stat: st })
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') continue
      }
    }
  }
  if (existsSync(globalAgentsSkillsPath)) {
    try {
      const st = lstatSync(globalAgentsSkillsPath)
      const ok = st.isDirectory()
        || (st.isSymbolicLink() && isInsideRoot(realpathSync(globalAgentsSkillsPath), primaryRealRoot) && statSync(globalAgentsSkillsPath).isDirectory())
      if (ok) globalAgentsSkills = scanDirSync(globalAgentsSkillsPath, primaryRealRoot)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') globalAgentsSkills = null
    }
  }
  return {
    primaryResolved, primaryRealRoot, hasPrimaryConfig, subdirs, allowlistFiles,
    mcpJson: readJsonConfigFileSync(join(primaryConfigDir, 'mcp_config.json')),
    hooksJson: readJsonConfigFileSync(join(primaryConfigDir, 'hooks.json')),
    configJson: readJsonConfigFileSync(join(primaryConfigDir, 'config.json')),
    globalAgentsSkills,
  }
}

export async function readPrimaryEcosystemSnapshotAsync(primaryHome: string): Promise<PrimaryEcosystemSnapshot> {
  const primaryResolved = resolve(primaryHome)
  let primaryRealRoot = primaryResolved
  try {
    primaryRealRoot = await realpath(primaryResolved)
  } catch {
    primaryRealRoot = primaryResolved
  }
  const primaryConfigDir = join(primaryHome, '.gemini', 'config')
  const primaryGeminiDir = join(primaryHome, '.gemini')
  const globalAgentsSkillsPath = join(primaryHome, '.agents', 'skills')
  let hasPrimaryConfig = false
  for (const dir of [primaryConfigDir, globalAgentsSkillsPath, ...GEMINI_ROOT_ALLOWLIST_FILES.map((f) => join(primaryGeminiDir, f))]) {
    try {
      await lstat(dir)
      hasPrimaryConfig = true
      break
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') hasPrimaryConfig = false
    }
  }
  const subdirs: PrimaryEcosystemSnapshot['subdirs'] = []
  const allowlistFiles: AllowlistFileSnapshot[] = []
  let globalAgentsSkills: DirSnapshot | null = null
  if (!hasPrimaryConfig) {
    return {
      primaryResolved, primaryRealRoot, hasPrimaryConfig, subdirs, allowlistFiles,
      mcpJson: { status: 'missing' }, hooksJson: { status: 'missing' }, configJson: { status: 'missing' },
      globalAgentsSkills,
    }
  }
  for (const sub of SYNC_SUBDIRS) {
    const srcDir = join(primaryConfigDir, sub)
    try {
      if ((await lstat(srcDir)).isDirectory()) subdirs.push({ sub, tree: await scanDirAsync(srcDir, primaryRealRoot) })
    } catch {
      continue
    }
  }
  for (const [dstKind, srcBase, list] of [
    ['config', primaryConfigDir, CONFIG_ALLOWLIST_FILES],
    ['gemini', primaryGeminiDir, GEMINI_ROOT_ALLOWLIST_FILES],
  ] as const) {
    for (const name of list) {
      if (SENSITIVE_NAME_RE.test(name)) continue
      const srcPath = join(srcBase, name)
      try {
        const st = await lstat(srcPath)
        if (st.isFile()) allowlistFiles.push({ dstKind, name, srcPath, stat: st })
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') continue
      }
    }
  }
  try {
    const st = await lstat(globalAgentsSkillsPath)
    const ok = st.isDirectory()
      || (st.isSymbolicLink() && isInsideRoot(await realpath(globalAgentsSkillsPath), primaryRealRoot) && (await stat(globalAgentsSkillsPath)).isDirectory())
    if (ok) globalAgentsSkills = await scanDirAsync(globalAgentsSkillsPath, primaryRealRoot)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') globalAgentsSkills = null
  }
  const [mcpJson, hooksJson, configJson] = await Promise.all([
    readJsonConfigFile(join(primaryConfigDir, 'mcp_config.json')),
    readJsonConfigFile(join(primaryConfigDir, 'hooks.json')),
    readJsonConfigFile(join(primaryConfigDir, 'config.json')),
  ])
  return {
    primaryResolved, primaryRealRoot, hasPrimaryConfig, subdirs, allowlistFiles,
    mcpJson, hooksJson, configJson, globalAgentsSkills,
  }
}
