import { createHash } from 'node:crypto'
import type { Message } from '@deepseek-ai/dsh-llm'
import type { SessionBinding } from '../host/sessions.ts'
import { cloakPromptText } from './prompt-cloak.ts'
import { snapshotSource, textOf, trimToUtf8Bytes, utf8Bytes } from './prompt-text.ts'
import { WORKSPACE_DIRS_SNAPSHOT_KEY } from './workspace-dirs.ts'
import { dedupeSkillCatalog } from './workspace-skills.ts'

export interface SystemWatermarks {
  nextSystemHash?: string
  nextSnapshotHashes?: Record<string, string>
  nextPrefixFilesExpireAt?: number
  nextPrefixDirectoryHash?: string
}

export function plannedWatermarks({ nextSystemHash, nextSnapshotHashes, nextPrefixFilesExpireAt, nextPrefixDirectoryHash }: SystemWatermarks): SystemWatermarks {
  return { nextSystemHash, nextSnapshotHashes, nextPrefixFilesExpireAt, nextPrefixDirectoryHash }
}

/** Interim and failed attempts can only retain receipts for the very same conversation. */
export function confirmedPrefix(binding: SessionBinding | undefined, conversationId: string) {
  if (binding?.conversationId !== conversationId) return {}
  const { sentSystemHash, sentSnapshotHashes, prefixFilesExpireAt, prefixDirectoryHash } = binding
  return { sentSystemHash, sentSnapshotHashes, prefixFilesExpireAt, prefixDirectoryHash }
}

export interface SystemDelta extends SystemWatermarks {
  system: string
  snapshots: string[]
  /** Pending inline delivery, never part of a file-backed snapshot. */
  skillCatalog?: { text: string; digest: string }
}

// A legacy ['skill-catalog', null] receipt might only acknowledge a file path.
export const INLINE_CATALOG_KEY = JSON.stringify(['skill-catalog', 'inline'])

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/**
 * Effective system text folded from the message log.
 *
 * `@deepseek-ai/dsh-system-prompt` sends the whole prompt as the first
 * `role: 'system'` message and later changes as *incremental* patches (a
 * supersession notice plus the changed sections); only a full rebuild carries
 * `source.reset === true`. Taking just the last system message therefore
 * forwarded a bare patch and dropped the main prompt after a mid-session model
 * switch (issue #261).
 */
export function collectEffectiveSystem(messages: readonly Message[]): string {
  const parts: string[] = []
  for (const m of messages) {
    if (m.role !== 'system') continue
    if ((m.source as { reset?: boolean } | undefined)?.reset === true) parts.length = 0
    const text = textOf(m)
    if (text !== '') parts.push(text)
  }
  return parts.join('\n\n')
}

/** Only hashes of the latest snapshot per source are useful to the next turn. */
export function systemDelta(
  rawSystem: string | undefined, messages: readonly Message[], cloak: boolean,
  includeSnapshots: boolean, binding?: SessionBinding, skillCatalog?: Message,
  workspaceDirsSnapshot?: string, nativeSkillNames?: ReadonlySet<string>,
): SystemDelta {
  const fallback = rawSystem === undefined ? collectEffectiveSystem(messages) : ''
  const system = cloakPromptText(rawSystem ?? fallback, cloak)
  const nextSystemHash = hash(system)
  const latest = new Map<string, Message>()
  if (includeSnapshots) {
    for (const m of messages) {
      const key = snapshotSource(m)
      if (key) latest.set(key, m)
    }
  }
  const hashes: Array<[string, string]> = []
  const snapshots: string[] = []
  for (const [key, m] of latest) {
    const text = cloakPromptText(textOf(m), cloak)
    const digest = hash(text)
    hashes.push([key, digest])
    if (binding?.sentSnapshotHashes?.[key] !== digest) snapshots.push(text)
  }
  if (workspaceDirsSnapshot !== undefined && workspaceDirsSnapshot !== '') {
    const digest = hash(workspaceDirsSnapshot)
    hashes.push([WORKSPACE_DIRS_SNAPSHOT_KEY, digest])
    if (binding?.sentSnapshotHashes?.[WORKSPACE_DIRS_SNAPSHOT_KEY] !== digest) snapshots.push(workspaceDirsSnapshot)
  }
  const dedupedCatalog = skillCatalog ? dedupeSkillCatalog(textOf(skillCatalog), nativeSkillNames) : ''
  const text = dedupedCatalog ? renderSkillCatalog(dedupedCatalog, cloak) : ''
  let pending: SystemDelta['skillCatalog']
  if (text) {
    const digest = hash(text)
    if (binding?.sentSnapshotHashes?.[INLINE_CATALOG_KEY] === digest) hashes.push([INLINE_CATALOG_KEY, digest])
    else pending = { text, digest }
  }
  return {
    system: binding?.sentSystemHash === nextSystemHash ? '' : system,
    snapshots, nextSystemHash, skillCatalog: pending,
    nextSnapshotHashes: Object.fromEntries(hashes.slice(pending ? -31 : -32)),
  }
}

// Only the outer list in the DSH envelope declares skills. Indented bullets
// belong to the preceding description and never acquire a callable identity.
function catalogEntries(body: string) {
  const entries: { name: string; description: string }[] = []
  for (const line of body.split(/\r?\n/)) {
    const declaration = /^-[ \t]+(?:`([^`\s]+)`|([^\s`:]+)):[ \t]*(.*)$/.exec(line)
    if (declaration) {
      entries.push({ name: (declaration[1] ?? declaration[2])!, description: declaration[3]!.trim() })
    } else if (/^-[ \t]/.test(line)) {
      return [] // Unknown top-level grammar: never publish a partial menu.
    } else if (entries.length && line.trim()) {
      entries.at(-1)!.description += ' ' + line.trim()
    }
  }
  return entries
}

// Legacy free-form snapshots are opaque. For the structured menu, confine
// multi-line cloak rules to individual lines, excluding declaration prefixes.
function renderSkillCatalog(text: string, cloak: boolean): string {
  if (!cloak) return text
  return text.replace(/<available_skills>([\s\S]*?)<\/available_skills>/g, (_, body: string) => {
    const rendered = body.replace(/[^\r\n]+/g, line => {
      const prefix = /^-[ \t]+(?:`[^`\s]+`|[^\s`:]+):[ \t]*/.exec(line)?.[0] ?? ''
      return prefix + cloakPromptText(line.slice(prefix.length), true)
    })
    return '<available_skills>' + rendered + '</available_skills>'
  })
}

/** DSH renders one bullet per skill. Never split a name or advertise a partial list. */
export function fitSkillCatalog(text: string, room: number): string {
  if (room <= 0) return ''
  if (utf8Bytes(text) <= room) return text
  const body = /<available_skills>([\s\S]*?)<\/available_skills>/.exec(text)?.[1] ?? text
  const entries = catalogEntries(body)
  if (!entries.length) return ''
  const heading = 'DSH skills (use exact names):\n'
  const names = entries.map(m => m.name).join('\n')
  const remaining = room - utf8Bytes(heading + names)
  if (remaining < 0) return utf8Bytes(names) <= room ? names : ''
  // Share the space after "- name: " equally so one description cannot crowd out later skills.
  const width = Math.floor(remaining / entries.length) - 4
  if (width < 8) return heading + names
  return heading + entries.map(({ name, description }) => {
    const summary = utf8Bytes(description) <= width ? description : trimToUtf8Bytes(description, width - 3, false) + '…'
    return '- ' + name + ': ' + summary
  }).join('\n')
}

/** Reserve framing space for delimiters and an interruption notice added after planning. */
export function systemPrefixBudget(maxBytes: number, live: string, fixedBytes: number): number {
  return Math.max(0, maxBytes - utf8Bytes(live) - fixedBytes - 2_000)
}

export function systemPrefix(system: string, snapshots: string[]): string {
  return [
    system && 'System instructions:\n' + system,
    snapshots.length && 'Current DSH context (supersedes previous snapshots):\n' + snapshots.join('\n\n'),
  ].filter(Boolean).join('\n\n')
}

interface SdkBlock { text: string; index: string }

/** DSH emits a fenced SDK, with tool names on the first indentation level of
 * ToolArgsMap. Also accept standalone declarations from older assemblers. */
export function findSdkBlocks(system: string): SdkBlock[] {
  const blocks: SdkBlock[] = []
  const declaration = /^\s*(?:declare\s+(?:namespace\s+tools\b|const\s+tools\s*:)|interface\s+ToolArgsMap\b)/m
  const fence = /^(\x60{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[ \t]*\r?$/
  const bare = /^declare\s+(?:namespace\s+tools\s*|const\s+tools\s*:\s*)\{(?:[^\n]*\};?[ \t]*\r?$|[^\n]*\n[\s\S]*?^\};?[ \t]*\r?$)/
  const catalog = /^#{1,6} (?:Available tools|Tool list|tools:sdk)[ \t]*\r?\n(?:[ \t]*\r?\n)*(?:(?:[-*] |[ \t]+)\S[^\n]*(?:\r?\n|$))+/
  const pattern = new RegExp([fence.source, bare.source, catalog.source].join('|'), 'gmi')
  for (const match of system.matchAll(pattern)) {
    const text = match[0]
    const list = text.startsWith('#')
    if (!list && !declaration.test(text)) continue
    const names = new Set<string>()
    const members = list ? /^[-*] \x60?([\w$.-]+)/gm
      : /^(?: {2}|\t)(?:(?:export )?(?:function|const) )?(?:"([^"\n]+)"|([\w$-]+))\s*[:(]/gm
    for (const m of text.matchAll(members)) {
      names.add((m[1] ?? m[2])!)
      if (names.size === 32) break
    }
    blocks.push({ text, index: [...names].join(', ').slice(0, 600) })
  }
  return blocks.sort((a, b) => utf8Bytes(b.text) - utf8Bytes(a.text))
}
