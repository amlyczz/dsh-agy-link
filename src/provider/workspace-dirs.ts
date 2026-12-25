// Pure helpers for DSH multi-folder workspace environments (DSH v0.4.0-alpha.1+).
//
// `@deepseek-ai/dsh-session-environment` injects other workspace directories into
// the session's `runtime-context` snapshot under the required section
// `session-environment:other-directories`. Extracting and watermarking these
// paths lets agy mount them via `--add-dir` / ACP `additionalDirectories` and
// keeps the model aware of them even when `forwardSystemPrompt` is false.
import type { Message } from '@deepseek-ai/dsh-llm'
import { textOf } from './prompt-text.ts'

export const WORKSPACE_DIRS_SECTION_NAME = 'session-environment:other-directories'
export const WORKSPACE_DIRS_SNAPSHOT_KEY = JSON.stringify([WORKSPACE_DIRS_SECTION_NAME, 'inline'])

const OTHER_DIRS_LINE_RE = /^Other directories of this session:\s*(\[[^\r\n]*\])\.\s*$/m

interface RuntimeContextSectionLike {
  name?: unknown
  text?: unknown
}

interface RuntimeContextSourceLike {
  kind?: unknown
  sections?: readonly RuntimeContextSectionLike[]
}

function parseDirsFromText(text: string): string[] {
  const match = OTHER_DIRS_LINE_RE.exec(text)
  if (!match?.[1]) return []
  try {
    const parsed: unknown = JSON.parse(match[1])
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
  } catch {
    return []
  }
}

/**
 * Extract additional workspace directories declared in the latest DSH
 * `runtime-context` snapshot (`session-environment:other-directories`).
 */
export function extractRuntimeWorkspaceDirs(messages: readonly Message[]): string[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (!msg || msg.role !== 'user') continue
    const source = (msg as unknown as { source?: RuntimeContextSourceLike }).source
    if (source?.kind !== 'runtime-context') continue
    if (Array.isArray(source.sections)) {
      const section = source.sections.find(
        (s) => s?.name === WORKSPACE_DIRS_SECTION_NAME && typeof s.text === 'string',
      )
      return section && typeof section.text === 'string' ? parseDirsFromText(section.text) : []
    }
    return parseDirsFromText(textOf(msg))
  }
  return []
}

/** Merge additional workspace directory lists, trimming and excluding the primary root. */
export function mergeWorkspaceDirs(
  primaryRoot: string,
  ...lists: readonly (readonly string[] | undefined)[]
): string[] {
  const primary = primaryRoot.trim()
  const out: string[] = []
  for (const list of lists) {
    if (!list) continue
    for (const raw of list) {
      if (typeof raw !== 'string') continue
      const trimmed = raw.trim()
      if (trimmed === '' || trimmed === primary || out.includes(trimmed)) continue
      out.push(trimmed)
    }
  }
  return out
}

/**
 * Format the concise workspace-directories context line for turns where full
 * `runtime-context` forwarding is off. Emits an empty-list update only when a
 * previous turn had acknowledged non-empty directories.
 */
export function workspaceDirsContextText(dirs: readonly string[], hadPrevious: boolean): string | undefined {
  if (dirs.length === 0 && !hadPrevious) return undefined
  return `Other directories of this session: ${JSON.stringify(dirs)}.`
}
