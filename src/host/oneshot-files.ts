// File-inlining, safe cwd resolution, and JSON-schema temp-file helpers used by the one-shot runner.
import { realpath as fsRealpath, realpathSync, statSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'

const realpathNative = promisify(fsRealpath.native)

/** Per-file inline cap; larger files are truncated. */
const INLINE_MAX_BYTES = 256 * 1024

const SENSITIVE_INLINE_RE = /(?:^|[/\\])(?:\.env(?:\.[^/\\]+)?|antigravity-oauth-token|\.primary-credential\.json|id_rsa|id_ed25519)(?:$|[/\\])/i

/** Truncate a buffer to <= max bytes without splitting a UTF-8 code point. */
function truncateUtf8(buf: Buffer, max: number): Buffer {
  if (buf.length <= max) return buf
  let end = max
  let i = end - 1
  let back = 0
  while (i >= 0 && (buf[i]! & 0xc0) === 0x80 && back < 3) {
    i--
    back++
  }
  if (i >= 0) {
    const lead = buf[i]!
    const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1
    if (i + need > end) end = i
  }
  return buf.subarray(0, end)
}

/** Text-detection: anything that is very likely not binary. */
function looksTextual(head: string): boolean {
  if (head === '') return true
  let suspicious = 0
  const n = Math.min(head.length, 2000)
  for (let i = 0; i < n; i++) {
    const c = head.charCodeAt(i)
    if (c === 0 || (c < 9 && c !== 0) || (c > 13 && c < 32)) suspicious++
  }
  return suspicious / n < 0.05
}

/**
 * Inline text files into the prompt (v0.2): each readable textual file inside
 * `cwd` becomes a fenced section. Paths escaping `cwd` (via `..`, symlinks, or
 * outside absolute paths) or naming sensitive credential files are refused.
 */
export async function inlineFiles(
  prompt: string,
  paths: readonly string[],
  cwd: string,
): Promise<string> {
  if (paths.length === 0) return prompt
  let rootReal: string | null = null
  try {
    // Use native OS realpath directly so symlink + ".." segments resolve physically
    // to match OS chdir/stat (avoiding JS wrapper lexical path.resolve() collapse).
    rootReal = await realpathNative(cwd)
  } catch {
    rootReal = null
  }
  const sections: string[] = []
  for (const raw of paths) {
    if (rootReal === null) {
      sections.push('--- file: ' + raw + ' (skipped: invalid workspace root - ' + raw + ') ---\n')
      continue
    }
    const candidate = isAbsolute(raw) ? resolve(raw) : resolve(rootReal, raw)
    let note = ''
    let body = ''
    try {
      const targetReal = await realpathNative(candidate)
      const rel = relative(rootReal, targetReal)
      if (rel.startsWith('..') || isAbsolute(rel) || SENSITIVE_INLINE_RE.test(targetReal)) {
        note = '(skipped: outside workspace boundary - ' + raw + ')'
      } else {
        const buf = await readFile(targetReal)
        if (!looksTextual(buf.subarray(0, Math.min(buf.length, 4096)).toString('utf8'))) {
          note = '(skipped: binary file - reference it by path and let agy read it with its own tools)'
        } else if (buf.byteLength > INLINE_MAX_BYTES) {
          note = '(truncated to the first ' + INLINE_MAX_BYTES + ' bytes)'
          body = truncateUtf8(buf, INLINE_MAX_BYTES).toString('utf8')
        } else {
          body = buf.toString('utf8')
        }
      }
    } catch {
      note = '(skipped: unreadable - ' + raw + ')'
    }
    sections.push('--- file: ' + candidate + ' ' + note + ' ---' + '\n' + body)
  }
  return prompt + '\n\n' + sections.join('\n\n')
}

/** Write a JSON schema to a temp file; returns the --json-schema argv tail. */
export async function schemaArgs(schema: unknown): Promise<{ args: string[]; cleanup: () => Promise<void> }> {
  const text = JSON.stringify(schema)
  const dir = await mkdtemp(join(tmpdir(), 'agy-schema-'))
  const file = join(dir, 'schema.json')
  await writeFile(file, text, 'utf8')
  return { args: ['--json-schema', file], cleanup: () => rm(dir, { recursive: true, force: true }) }
}

export type DirectoryProbe =
  | { kind: 'absent' }
  | { kind: 'dir'; path: string }
  | { kind: 'missing'; path: string; code: 'ENOENT' | 'ENOTDIR' }
  | { kind: 'not_dir'; path: string }
  | { kind: 'error'; path: string; code?: string; message: string }

type StatDirResult =
  | { dir: string }
  | 'not_dir'
  | { missing: 'ENOENT' | 'ENOTDIR' }
  | { error: { code?: string; message: string } }

function statDirectory(target: string): StatDirResult {
  try {
    if (!statSync(target).isDirectory()) return 'not_dir'
    // Canonicalize once via native OS realpath so spawn cwd and inlineFiles() agree on
    // the physical directory (Node's JS realpathSync() lexically collapses ".." before
    // resolving symlinks, whereas realpathSync.native() matches OS stat/chdir).
    return { dir: realpathSync.native(target) }
  } catch (err) {
    const e = err as NodeJS.ErrnoException
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return { missing: e.code }
    return { error: { ...(e.code !== undefined ? { code: e.code } : {}), message: e.message || String(err) } }
  }
}

/**
 * Probe a workspace candidate using `statSync(...).isDirectory()` and canonicalize
 * valid directories with `realpathSync()`. Preserves exact existing directory paths
 * (including trailing spaces) and only tries the trimmed path on ENOENT/ENOTDIR.
 */
export function probeDirectoryCandidate(raw: unknown): DirectoryProbe {
  if (typeof raw !== 'string' || raw.trim() === '') return { kind: 'absent' }
  const first = statDirectory(raw)
  if (first === 'not_dir') return { kind: 'not_dir', path: raw }
  if ('dir' in first) return { kind: 'dir', path: first.dir }
  if ('error' in first) return { kind: 'error', path: raw, ...first.error }

  const trimmed = raw.trim()
  if (trimmed !== raw) {
    const second = statDirectory(trimmed)
    if (second === 'not_dir') return { kind: 'not_dir', path: trimmed }
    if ('dir' in second) return { kind: 'dir', path: second.dir }
    if ('error' in second) return { kind: 'error', path: trimmed, ...second.error }
  }
  return { kind: 'missing', path: raw, code: first.missing }
}

export type SpawnCwdResolution =
  | { ok: true; cwd: string | undefined }
  | { ok: false; error: string }

function formatInvalidCwdError(
  label: string,
  probe: Exclude<DirectoryProbe, { kind: 'absent' | 'dir' }>,
): string {
  if (probe.kind === 'not_dir') return `${label} is not a directory: ${probe.path}`
  if (probe.kind === 'error') {
    return `${label} is inaccessible (${probe.code ?? 'error'}): ${probe.path}: ${probe.message}`
  }
  return `${label} does not exist (${probe.code}): ${probe.path}`
}

/**
 * Resolve a spawn cwd while distinguishing absent from invalid inputs.
 * - Both absent -> `{ ok: true, cwd: undefined }`
 * - Explicit `cwd` or configured `fallbackWorkspaceRoot` present -> must be an
 *   existing directory (preserving trailing spaces; falling back to trimmed
 *   only on ENOENT/ENOTDIR), otherwise fails closed without falling back to host cwd.
 */
export function resolveSpawnCwd(
  cwd: string | undefined,
  fallbackWorkspaceRoot: string | undefined,
): SpawnCwdResolution {
  const explicit = probeDirectoryCandidate(cwd)
  if (explicit.kind === 'dir') return { ok: true, cwd: explicit.path }
  if (explicit.kind !== 'absent') {
    return { ok: false, error: formatInvalidCwdError('Workspace cwd', explicit) }
  }

  const fallback = probeDirectoryCandidate(fallbackWorkspaceRoot)
  if (fallback.kind === 'dir') return { ok: true, cwd: fallback.path }
  if (fallback.kind !== 'absent') {
    return { ok: false, error: formatInvalidCwdError('Configured workspaceRoot', fallback) }
  }
  return { ok: true, cwd: undefined }
}

/**
 * Directory-aware candidate chain (e.g. `[cfg.workspaceRoot, session.header.cwd]`).
 * Returns the first valid canonical directory, falling through only on absent or ENOENT/ENOTDIR.
 * Intentional fail-closed behavior: non-missing errors (such as a configured regular file or
 * EACCES) terminate the chain immediately so misconfigurations surface instead of being masked
 * by a later candidate. If all non-empty candidates are missing, returns the first invalid
 * candidate so downstream callers fail closed instead of inheriting host `process.cwd()`.
 */
export function resolveDirectoryChain(candidates: readonly unknown[]): string | undefined {
  let firstMissing: string | undefined
  for (const raw of candidates) {
    const probe = probeDirectoryCandidate(raw)
    if (probe.kind === 'dir') return probe.path
    if (probe.kind === 'absent') continue
    if (probe.kind === 'missing') {
      if (firstMissing === undefined) firstMissing = probe.path
      continue
    }
    return probe.path
  }
  return firstMissing
}

export type OneShotCwdPromptPrep =
  | { ok: true; cwd: string | undefined; prompt: string }
  | { ok: false; error: string }

/**
 * Pre-flight cwd validation + optional file inlining for one-shot runs.
 * Fails closed before inlining or spawning whenever an explicit cwd or
 * configured fallback workspaceRoot is invalid.
 */
export async function prepareOneShotCwdAndPrompt(
  rawPrompt: string,
  reqCwd: string | undefined,
  workspaceRoot: string | undefined,
  readPaths: readonly string[] | undefined,
): Promise<OneShotCwdPromptPrep> {
  const cwdRes = resolveSpawnCwd(reqCwd, workspaceRoot)
  if (!cwdRes.ok) return cwdRes
  let prompt = rawPrompt
  if (readPaths && readPaths.length > 0) {
    prompt = await inlineFiles(prompt, readPaths, cwdRes.cwd ?? process.cwd())
  }
  return { ok: true, cwd: cwdRes.cwd, prompt }
}
