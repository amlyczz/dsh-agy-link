// Deduplicate DSH's forwarded `<available_skills>` catalog against workspace
// skills that AGY already discovers natively (`.agents/skills/*/SKILL.md` etc.)
// so project skills are not injected twice into the same conversation.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const AGY_SKILL_ROOTS = ['.agents', '.agent', '_agents', '_agent'] as const
const MAX_ANCESTOR_DEPTH = 16
const FRONTMATTER_RE = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/
const NAME_LINE_RE = /^name:[ \t]*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s#\r\n]+))/m
const DECLARATION_RE = /^-[ \t]+(?:`([^`\s]+)`|([^\s`:]+)):[ \t]*(.*)$/
const AVAILABLE_SKILLS_RE = /<available_skills>([\s\S]*?)<\/available_skills>/

function readSkillName(skillMdPath: string, fallback: string): string {
  try {
    const head = readFileSync(skillMdPath, 'utf8').slice(0, 1024)
    const fm = FRONTMATTER_RE.exec(head)?.[1]
    if (fm) {
      const m = NAME_LINE_RE.exec(fm)
      const parsed = (m?.[1] ?? m?.[2] ?? m?.[3] ?? '').trim()
      if (parsed !== '') return parsed
    }
  } catch {
    return fallback
  }
  return fallback
}

/** Collect directories from `start` up to the enclosing `.git` root (or just `start`). */
function scanChain(start: string): string[] {
  const abs = resolve(start)
  const chain: string[] = []
  let cur = abs
  let foundGit = false
  for (let i = 0; i < MAX_ANCESTOR_DEPTH; i++) {
    chain.push(cur)
    if (existsSync(join(cur, '.git'))) {
      foundGit = true
      break
    }
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return foundGit ? chain : [abs]
}

/**
 * Discover skill names that AGY natively loads from workspace customization
 * directories (`{workspace, ...ancestors up to .git}/{.agents,.agent,_agents,_agent}/skills/<dir>/SKILL.md`).
 */
export function discoverAgyNativeSkillNames(dirs: readonly string[]): ReadonlySet<string> {
  const names = new Set<string>()
  const visitedDirs = new Set<string>()
  for (const raw of dirs) {
    const trimmed = raw.trim()
    if (trimmed === '') continue
    for (const dir of scanChain(trimmed)) {
      if (visitedDirs.has(dir)) continue
      visitedDirs.add(dir)
      for (const root of AGY_SKILL_ROOTS) {
        const skillsDir = join(dir, root, 'skills')
        if (!existsSync(skillsDir)) continue
        let entries
        try {
          entries = readdirSync(skillsDir, { withFileTypes: true })
        } catch {
          continue
        }
        for (const entry of entries) {
          if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
          const skillMd = join(skillsDir, entry.name, 'SKILL.md')
          if (!existsSync(skillMd)) continue
          names.add(readSkillName(skillMd, entry.name))
        }
      }
    }
  }
  return names
}

/**
 * Strip entries from a structured DSH `<available_skills>` catalog whose exact
 * skill name is already natively discovered by AGY. Returns `''` when all
 * structured entries were native; leaves unstructured catalogs untouched.
 */
export function dedupeSkillCatalog(text: string, nativeNames?: ReadonlySet<string>): string {
  if (!text || !nativeNames || nativeNames.size === 0) return text
  const match = AVAILABLE_SKILLS_RE.exec(text)
  if (!match) return text

  const body = match[1]!
  const lines = body.split(/\r?\n/)
  const keptBlocks: string[][] = []
  let current: { name: string; lines: string[] } | null = null
  let totalStructured = 0
  let dropped = 0

  const flush = () => {
    if (!current) return
    if (nativeNames.has(current.name)) dropped++
    else keptBlocks.push(current.lines)
    current = null
  }

  for (const line of lines) {
    const decl = DECLARATION_RE.exec(line)
    if (decl) {
      flush()
      totalStructured++
      current = { name: (decl[1] ?? decl[2])!, lines: [line] }
    } else if (/^-[ \t]/.test(line)) {
      // Unknown top-level grammar: preserve original text verbatim.
      return text
    } else if (current) {
      current.lines.push(line)
    }
  }
  flush()

  if (totalStructured === 0 || dropped === 0) return text
  if (keptBlocks.length === 0) return ''

  const rebuilt = '\n' + keptBlocks.map(b => b.join('\n')).join('\n') + '\n'
  return text.slice(0, match.index) + '<available_skills>' + rebuilt + '</available_skills>' + text.slice(match.index + match[0].length)
}
