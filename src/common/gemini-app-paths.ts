// Cross-platform workspace path normalization and prompt formatting for Gemini App.
// Handles Windows native (`D:\...`), WSL2 (`\\wsl.localhost\<distro>\...`,
// `\\wsl$\<distro>\...`, `/mnt/<drive>/...`, POSIX `/home/...`), macOS (`/Users/...`,
// `/Volumes/...`, `~/...`), and Linux (`/home/...`) deterministically with zero Node I/O.

import type { HandoffJobSpec } from './gemini-app-types.ts'

export type TargetPathPlatform = 'win32' | 'darwin' | 'linux'

export type WorkspacePathSourceKind = 'win32' | 'wsl-unc' | 'wsl-mnt' | 'wsl-posix' | 'posix'

export interface NormalizedWorkspacePath {
  /** Path formatted for the target desktop driver (`win32`, `darwin`, or `linux`). */
  readonly workdir: string
  /** Original input path before normalization. */
  readonly rawWorkdir: string
  /** Classified source path flavor. */
  readonly sourceKind: WorkspacePathSourceKind
  /** Diagnostic note when a WSL distro assumption was used. */
  readonly note?: string
}

export interface NormalizePathOptions {
  /** WSL distribution name used when converting bare POSIX paths on Windows (default: `Ubuntu`). */
  readonly wslDistro?: string
  /** Home directory used to expand leading `~` or `~/...`. */
  readonly homeDir?: string
}

const DEFAULT_WSL_DISTRO = 'Ubuntu'

function unwrapFileUrl(raw: string): string {
  if (!/^file:\/\//i.test(raw)) return raw
  let rest = raw.replace(/^file:\/\//i, '')
  try {
    rest = decodeURIComponent(rest)
  } catch (err) {
    void err
  }
  // `file:///D:/proj` -> `D:/proj`; `file://localhost/Users/...` -> `/Users/...`
  if (/^localhost\//i.test(rest)) rest = rest.slice('localhost'.length)
  if (/^\/[a-zA-Z]:[\\/]/.test(rest)) rest = rest.slice(1)
  return rest
}

function expandHome(raw: string, homeDir?: string): string {
  if (!homeDir) return raw
  if (raw === '~') return homeDir
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    const cleanHome = homeDir.replace(/[\\/]+$/, '')
    return `${cleanHome}${raw.slice(1)}`
  }
  return raw
}

function trimWinTrailing(path: string): string {
  const clean = path.replace(/\//g, '\\')
  if (/^[a-zA-Z]:\\?$/.test(clean)) return `${clean[0]!.toUpperCase()}:\\`
  return clean.replace(/\\+$/, '')
}

function trimPosixTrailing(path: string): string {
  const clean = path.replace(/\\/g, '/').replace(/\/{2,}/g, '/')
  if (clean === '/') return '/'
  return clean.replace(/\/+$/, '')
}

function parseWslUnc(path: string): { distro: string; subpath: string } | null {
  const slash = path.replace(/\\/g, '/')
  const m = slash.match(/^\/\/(?:wsl\.localhost|wsl\$)\/([^/]+)(\/.*)?$/i)
  if (!m?.[1]) return null
  return { distro: m[1], subpath: m[2] ?? '/' }
}

function parseWslMount(path: string): { drive: string; rest: string } | null {
  const slash = path.replace(/\\/g, '/')
  const m = slash.match(/^\/mnt\/([a-zA-Z])(\/.*)?$/)
  if (!m?.[1]) return null
  return { drive: m[1].toUpperCase(), rest: m[2] ?? '' }
}

function isWinDrivePath(path: string): boolean {
  return /^[a-zA-Z]:(?:[\\/]|$)/.test(path)
}

/**
 * Normalize a workspace directory path for a target Gemini App desktop platform.
 * Preserves native Windows, WSL2 (`\\wsl.localhost\...` & `/mnt/<drive>`),
 * macOS, and Linux conventions cleanly across single-OS and dual-boot/WSL setups.
 */
export function normalizeWorkspacePathForPlatform(
  rawPath: string,
  targetPlatform: TargetPathPlatform,
  opts: NormalizePathOptions = {},
): NormalizedWorkspacePath {
  const rawWorkdir = rawPath.trim()
  if (!rawWorkdir) {
    return { workdir: '', rawWorkdir: '', sourceKind: 'posix' }
  }
  const expanded = expandHome(unwrapFileUrl(rawWorkdir), opts.homeDir)
  const wslUnc = parseWslUnc(expanded)
  const wslMnt = parseWslMount(expanded)
  const distro = opts.wslDistro?.trim() || DEFAULT_WSL_DISTRO

  if (targetPlatform === 'win32') {
    if (wslUnc) {
      const winSub = wslUnc.subpath.replace(/\//g, '\\').replace(/\\+$/, '')
      return {
        workdir: `\\\\wsl.localhost\\${wslUnc.distro}${winSub}`,
        rawWorkdir,
        sourceKind: 'wsl-unc',
      }
    }
    if (wslMnt) {
      const winRest = wslMnt.rest.replace(/\//g, '\\').replace(/\\+$/, '')
      return {
        workdir: winRest ? `${wslMnt.drive}:${winRest}` : `${wslMnt.drive}:\\`,
        rawWorkdir,
        sourceKind: 'wsl-mnt',
      }
    }
    if (isWinDrivePath(expanded)) {
      const fixed = `${expanded[0]!.toUpperCase()}${expanded.slice(1)}`
      return { workdir: trimWinTrailing(fixed), rawWorkdir, sourceKind: 'win32' }
    }
    if (expanded.startsWith('/')) {
      const winSub = trimPosixTrailing(expanded).replace(/\//g, '\\')
      return {
        workdir: `\\\\wsl.localhost\\${distro}${winSub}`,
        rawWorkdir,
        sourceKind: 'wsl-posix',
        note: `Mapped WSL POSIX path using distro "${distro}"`,
      }
    }
    return { workdir: trimWinTrailing(expanded), rawWorkdir, sourceKind: 'win32' }
  }

  if (targetPlatform === 'linux') {
    if (wslUnc) {
      return {
        workdir: trimPosixTrailing(wslUnc.subpath),
        rawWorkdir,
        sourceKind: 'wsl-unc',
      }
    }
    if (isWinDrivePath(expanded)) {
      const drive = expanded[0]!.toLowerCase()
      const rest = expanded.slice(2).replace(/\\/g, '/').replace(/^\/+/, '')
      return {
        workdir: trimPosixTrailing(rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`),
        rawWorkdir,
        sourceKind: 'win32',
      }
    }
    return {
      workdir: trimPosixTrailing(expanded),
      rawWorkdir,
      sourceKind: wslMnt ? 'wsl-mnt' : 'posix',
    }
  }

  // darwin (macOS)
  return {
    workdir: trimPosixTrailing(expanded),
    rawWorkdir,
    sourceKind: 'posix',
  }
}

/**
 * Format a path for embedding inside Gemini App prompt text so Markdown / UI
 * renderers never swallow backslashes before dotfiles (e.g. `\.gemini-handoff`).
 * Keeps canonical `\\wsl.localhost\...` UNC paths intact.
 */
export function formatPathForPrompt(path: string): string {
  const trimmed = path.trim()
  if (/^\\\\(?:wsl\.localhost|wsl\$)\\/i.test(trimmed)) return trimmed
  if (isWinDrivePath(trimmed)) return trimmed.replace(/\\/g, '/')
  return trimmed
}

/** Extract the final directory name (works for Windows, WSL UNC, macOS, and Linux paths). */
export function workspaceFolderName(path: string): string {
  const trimmed = path.trim().replace(/[\\/]+$/, '')
  if (!trimmed) return ''
  const parts = trimmed.split(/[\\/]+/).filter(Boolean)
  return parts[parts.length - 1] ?? ''
}

/** Build the cross-platform handoff instruction sent to Gemini App's composer. */
export function buildHandoffInstructionPrompt(
  spec: HandoffJobSpec,
  targetPlatform: TargetPathPlatform,
  opts: NormalizePathOptions = {},
): string {
  const norm = normalizeWorkspacePathForPlatform(spec.workdir, targetPlatform, opts)
  const sep = norm.sourceKind === 'wsl-unc' ? '\\' : '/'
  const joinClean = (base: string, ...parts: string[]): string => {
    const cleanBase = formatPathForPrompt(base).replace(/[\\/]+$/, '')
    const suffix = parts.map((p) => p.replace(/^[\\/]+|[\\/]+$/g, '')).filter(Boolean).join(sep)
    return suffix ? `${cleanBase}${sep}${suffix}` : cleanBase
  }
  const projectDir = formatPathForPrompt(norm.workdir)
  const promptFile = joinClean(projectDir, '.gemini-handoff', `prompt-${spec.jobId}.md`)
  const progressFile = joinClean(projectDir, '.gemini-handoff', `progress-${spec.jobId}.jsonl`)
  const resultFile = joinClean(projectDir, '.gemini-handoff', `result-${spec.jobId}.md`)
  return [
    `Project folder: \`${projectDir}\`.`,
    `Read the full task instructions from \`${promptFile}\`.`,
    `Write incremental JSONL progress lines to \`${progressFile}\` and the final Markdown answer to \`${resultFile}\`.`,
    `When finished, append {"ts":<epoch_ms>,"phase":"completed"} to \`${progressFile}\`.`,
  ].join(' ')
}
