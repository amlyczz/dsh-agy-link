// Event-driven filesystem handoff watcher for Gemini App (Task Mode).
// Uses fs.watch + low-frequency fallback polling to tail progress.jsonl by byte
// offset and read lossless result.md with near-zero CPU overhead.

import { watch, existsSync, mkdirSync, readFileSync, statSync, openSync, readSync, closeSync } from 'node:fs'
import { mkdir, readFile, rm, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { writeFileAtomic, writeFileAtomicSync } from '../../common/atomic-write.ts'
import type { HandoffJobSpec, HandoffProgressEvent } from '../../common/gemini-app-types.ts'
import {
  HANDOFF_GIT_EXCLUDE_ENTRY,
  parseHandoffProgressLine,
} from '../../domain/gemini-app/handoff-contract.ts'

export interface WatchHandoffOptions {
  readonly signal?: AbortSignal
  readonly pollIntervalMs?: number
  readonly idleTimeoutMs?: number
}

export interface HandoffStreamEvent {
  readonly kind: 'progress' | 'result'
  readonly progress?: HandoffProgressEvent
  readonly resultMarkdown?: string
}

function resolveGitExcludeFile(workdir: string): string | null {
  const dotGit = join(workdir, '.git')
  if (!existsSync(dotGit)) return null
  let commonGitDir: string | null = null
  const info = statSync(dotGit)
  if (info.isDirectory()) {
    commonGitDir = dotGit
  } else if (info.isFile()) {
    const firstLine = readFileSync(dotGit, 'utf8').split(/\r?\n/)[0]?.trim() ?? ''
    const match = firstLine.match(/^gitdir:\s*(.+)$/i)
    if (!match?.[1]) return null
    const rawGitDir = match[1].trim()
    const resolvedGitDir = isAbsolute(rawGitDir) ? rawGitDir : resolve(workdir, rawGitDir)
    const commonDirFile = join(resolvedGitDir, 'commondir')
    if (existsSync(commonDirFile)) {
      const rel = readFileSync(commonDirFile, 'utf8').trim()
      commonGitDir = rel ? resolve(resolvedGitDir, rel) : resolvedGitDir
    } else {
      commonGitDir = resolvedGitDir
    }
  }
  return commonGitDir ? join(commonGitDir, 'info', 'exclude') : null
}

/**
 * Ensure `.gemini-handoff/` is listed in `<workdir>/.git/info/exclude` (including
 * Git worktrees where `.git` is a file pointing to `gitdir:`) so tracked `.gitignore`
 * stays untouched.
 */
export function ensureGitExclude(workdir: string): boolean {
  const excludeFile = resolveGitExcludeFile(workdir)
  if (!excludeFile) return false
  mkdirSync(dirname(excludeFile), { recursive: true })
  const existing = existsSync(excludeFile) ? readFileSync(excludeFile, 'utf8') : ''
  const lines = existing.split(/\r?\n/).map((l) => l.trim())
  if (lines.includes(HANDOFF_GIT_EXCLUDE_ENTRY)) return false
  const prefix = existing.length > 0 && !existing.endsWith('\n') ? `${existing}\n` : existing
  writeFileAtomicSync(excludeFile, `${prefix}${HANDOFF_GIT_EXCLUDE_ENTRY}\n`, 0o644)
  return true
}

/** Create the handoff directory and atomically write `prompt.md`. */
export async function prepareHandoffJob(spec: HandoffJobSpec, promptMarkdown: string): Promise<void> {
  await mkdir(spec.handoffDir, { recursive: true })
  await writeFileAtomic(spec.promptFile, promptMarkdown, 0o600)
}

/** Delete ONLY this job's files from the shared handoff dir (never the dir). */
export async function cleanupHandoffJob(spec: HandoffJobSpec): Promise<void> {
  await Promise.all(
    [spec.promptFile, spec.progressFile, spec.resultFile].map((p) => rm(p, { force: true }).catch(() => undefined)),
  )
}

/** Read new UTF-8 bytes appended to `filePath` starting at `offset`. */
function readAppendedChunk(filePath: string, offset: number): { text: string; nextOffset: number } {
  if (!existsSync(filePath)) return { text: '', nextOffset: offset }
  const size = statSync(filePath).size
  if (size <= offset) return { text: '', nextOffset: offset }
  const length = size - offset
  const buf = Buffer.allocUnsafe(length)
  const fd = openSync(filePath, 'r')
  try {
    const bytesRead = readSync(fd, buf, 0, length, offset)
    return { text: buf.subarray(0, bytesRead).toString('utf8'), nextOffset: offset + bytesRead }
  } finally {
    closeSync(fd)
  }
}

/**
 * Watch a handoff job directory and yield parsed progress events plus the final
 * `result.md` payload once completed.
 */
export async function* watchHandoffJob(
  spec: HandoffJobSpec,
  opts: WatchHandoffOptions = {},
): AsyncIterable<HandoffStreamEvent> {
  const pollIntervalMs = Math.max(50, opts.pollIntervalMs ?? 500)
  const idleTimeoutMs = opts.idleTimeoutMs ?? 0
  let offset = 0
  let remainder = ''
  let lastActivityAt = Date.now()
  let wakeResolve: (() => void) | null = null

  const wake = (): void => {
    const fn = wakeResolve
    wakeResolve = null
    fn?.()
  }

  const waitNext = (): Promise<void> =>
    new Promise((resolve) => {
      wakeResolve = resolve
    })

  const onAbort = (): void => wake()
  opts.signal?.addEventListener('abort', onAbort, { once: true })

  const watcher = startSafeDirWatcher(spec.handoffDir, wake)
  const timer = setInterval(() => wake(), pollIntervalMs)
  timer.unref?.()
  let stableDirectSig: string | null = null

  try {
    while (true) {
      if (opts.signal?.aborted) return

      const chunk = readAppendedChunk(spec.progressFile, offset)
      if (chunk.text.length > 0) {
        offset = chunk.nextOffset
        lastActivityAt = Date.now()
        const combined = remainder + chunk.text
        const parts = combined.split('\n')
        remainder = parts.pop() ?? ''
        for (const line of parts) {
          const parsed = parseHandoffProgressLine(line)
          if (!parsed) continue
          yield { kind: 'progress', progress: parsed }
          if (parsed.phase === 'completed') {
            const md = await readResultIfPresent(spec.resultFile)
            if (md !== null) yield { kind: 'result', resultMarkdown: md }
            return
          }
          if (parsed.phase === 'failed' || parsed.phase === 'cancelled') {
            return
          }
        }
      }

      const directSig = await readResultSignature(spec.resultFile)
      if (directSig !== null) {
        if (stableDirectSig === directSig) {
          const directResult = await readResultIfPresent(spec.resultFile)
          if (directResult !== null) {
            yield { kind: 'result', resultMarkdown: directResult }
            return
          }
        } else {
          stableDirectSig = directSig
          lastActivityAt = Date.now()
        }
      } else {
        stableDirectSig = null
      }

      if (idleTimeoutMs > 0 && Date.now() - lastActivityAt >= idleTimeoutMs) {
        throw new Error(`handoff job ${spec.jobId} timed out after ${idleTimeoutMs}ms of inactivity`)
      }

      await waitNext()
    }
  } finally {
    clearInterval(timer)
    watcher?.close()
    opts.signal?.removeEventListener('abort', onAbort)
  }
}

function startSafeDirWatcher(dir: string, onChange: () => void): { close(): void } | null {
  if (!existsSync(dir)) return null
  try {
    const w = watch(dir, { persistent: false }, () => onChange())
    w.on('error', () => {
      w.close()
    })
    return w
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'EMFILE' || code === 'ENFILE' || code === 'ENOSPC' || code === 'ENOENT') {
      return null
    }
    throw err
  }
}

async function readResultSignature(resultFile: string): Promise<string | null> {
  if (!existsSync(resultFile)) return null
  const info = await stat(resultFile).catch(() => null)
  if (!info || !info.isFile() || info.size === 0) return null
  return `${info.size}:${info.mtimeMs}`
}

async function readResultIfPresent(resultFile: string): Promise<string | null> {
  if (!existsSync(resultFile)) return null
  const info = await stat(resultFile)
  if (!info.isFile() || info.size === 0) return null
  return readFile(resultFile, 'utf8')
}
