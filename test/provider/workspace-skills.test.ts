import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Message } from '@deepseek-ai/dsh-llm'
import { systemDelta } from '../../src/provider/system-budget.ts'
import { dedupeSkillCatalog, discoverAgyNativeSkillNames } from '../../src/provider/workspace-skills.ts'
import { msg } from '../helpers/adapter-fixtures.ts'

function writeSkill(base: string, root: string, dirName: string, content: string) {
  const dir = join(base, root, 'skills', dirName)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), content, 'utf8')
}

test('discoverAgyNativeSkillNames parses frontmatter, falls back to folder name, and walks to .git root', () => {
  const outer = mkdtempSync(join(tmpdir(), 'agy-ws-skills-'))
  try {
    // Skill outside git repo should not be picked up from inside the git repo.
    writeSkill(outer, '.agents', 'outer-skill', '---\nname: outer-skill\n---\n')
    const repo = join(outer, 'repo')
    const sub = join(repo, 'packages', 'app')
    mkdirSync(join(repo, '.git'), { recursive: true })
    mkdirSync(sub, { recursive: true })

    writeSkill(repo, '.agents', 'dir-alpha', '---\nname: fefw-modding\ndescription: Modding\n---\n')
    writeSkill(repo, '.agent', 'dir-beta', '---\nname: "quoted-skill"\n---\n')
    writeSkill(repo, '_agent', 'dir-gamma', "---\nname: 'single-quoted'\n---\n")
    writeSkill(repo, '_agent', 'no-name-fm', '---\ndescription: missing name\n---\n')
    writeSkill(sub, '_agents', 'fallback-name', '# No frontmatter\n')

    // Non-directory entry, directory without SKILL.md, unreadable SKILL.md (dir),
    // and a skills path that is a file rather than a directory.
    writeFileSync(join(repo, '.agents', 'skills', 'README.md'), 'ignore me', 'utf8')
    mkdirSync(join(repo, '.agents', 'skills', 'no-skill-md'), { recursive: true })
    mkdirSync(join(repo, '.agents', 'skills', 'dir-as-skill-md', 'SKILL.md'), { recursive: true })
    mkdirSync(join(sub, '.agent'), { recursive: true })
    writeFileSync(join(sub, '.agent', 'skills'), 'not a directory', 'utf8')

    // Also pass blank entries and overlapping dirs to exercise trimming & visitedDirs dedupe.
    const found = discoverAgyNativeSkillNames(['', '   ', sub, repo, sub])
    assert.deepEqual(
      [...found].sort(),
      ['dir-as-skill-md', 'fallback-name', 'fefw-modding', 'no-name-fm', 'quoted-skill', 'single-quoted'],
    )
    assert.equal(found.has('outer-skill'), false)

    // Directory without any enclosing .git only scans itself (no ancestor walk).
    const outerFound = discoverAgyNativeSkillNames([outer])
    assert.deepEqual([...outerFound], ['outer-skill'])
  } finally {
    rmSync(outer, { recursive: true, force: true })
  }
})

test('dedupeSkillCatalog removes native workspace skills (including multiline descriptions) and keeps DSH-only skills', () => {
  const raw = [
    '<system-reminder>',
    'Intro line.',
    '<available_skills>',
    '- `dsh-doc`: DSH documentation skill.',
    '- `fefw-modding`: Modding workflow.',
    '  continued line',
    '  - nested detail',
    '- `office`: Create Word and Excel files.',
    '- reverse-engineer-anything: Reverse engineering.',
    '</available_skills>',
    'Outro line.',
    '</system-reminder>',
  ].join('\n')

  const native = new Set(['fefw-modding', 'reverse-engineer-anything'])
  const deduped = dedupeSkillCatalog(raw, native)
  assert.ok(deduped.includes('- `dsh-doc`: DSH documentation skill.'))
  assert.ok(deduped.includes('- `office`: Create Word and Excel files.'))
  assert.ok(deduped.includes('Intro line.') && deduped.includes('Outro line.'))
  assert.doesNotMatch(deduped, /fefw-modding|continued line|nested detail|reverse-engineer-anything/)
})

test('dedupeSkillCatalog returns empty string when all skills are native and preserves unstructured catalogs', () => {
  const allNative = '<system-reminder>\n<available_skills>\n- `a`: one\n- `b`: two\n</available_skills>\n</system-reminder>'
  assert.equal(dedupeSkillCatalog('', new Set(['a'])), '')
  assert.equal(dedupeSkillCatalog(allNative, undefined), allNative)
  assert.equal(dedupeSkillCatalog(allNative, new Set()), allNative)
  assert.equal(dedupeSkillCatalog(allNative, new Set(['a', 'b'])), '')
  assert.equal(dedupeSkillCatalog(allNative, new Set(['c'])), allNative)

  const unstructured = '<system-reminder>\n- a: one\n</system-reminder>'
  assert.equal(dedupeSkillCatalog(unstructured, new Set(['a'])), unstructured)

  const emptyBlock = '<system-reminder>\n<available_skills>\n\n</available_skills>\n</system-reminder>'
  assert.equal(dedupeSkillCatalog(emptyBlock, new Set(['a'])), emptyBlock)

  const unknownBullet = '<system-reminder>\n<available_skills>\n- `a`: one\n- malformed entry without colon\n</available_skills>\n</system-reminder>'
  assert.equal(dedupeSkillCatalog(unknownBullet, new Set(['a'])), unknownBullet)
})

test('systemDelta drops native workspace skills from skillCatalog and skips empty catalog', () => {
  const raw = '<system-reminder>\n<available_skills>\n- `dsh-doc`: DSH docs\n- `fefw-modding`: Local mod\n</available_skills>\n</system-reminder>'
  const cat = { ...msg('user', raw), source: { kind: 'skill-catalog', form: 'catalog' } } as unknown as Message

  const partial = systemDelta('', [], false, false, undefined, cat, undefined, new Set(['fefw-modding']))
  assert.ok(partial.skillCatalog?.text.includes('dsh-doc'))
  assert.doesNotMatch(partial.skillCatalog?.text ?? '', /fefw-modding/)

  const empty = systemDelta('', [], false, false, undefined, cat, undefined, new Set(['dsh-doc', 'fefw-modding']))
  assert.equal(empty.skillCatalog, undefined)
})

test('discoverAgyNativeSkillNames follows symlinked skill directories', () => {
  const outer = mkdtempSync(join(tmpdir(), 'agy-ws-skills-link-'))
  try {
    const target = join(outer, 'shared-skill')
    mkdirSync(target, { recursive: true })
    writeFileSync(join(target, 'SKILL.md'), '---\nname: linked-skill\n---\n', 'utf8')
    const ws = join(outer, 'ws')
    const skillsDir = join(ws, '.agents', 'skills')
    mkdirSync(skillsDir, { recursive: true })
    try {
      symlinkSync(target, join(skillsDir, 'linked-dir'), 'junction')
    } catch {
      return
    }
    const found = discoverAgyNativeSkillNames([ws])
    assert.equal(found.has('linked-skill'), true)
  } finally {
    rmSync(outer, { recursive: true, force: true })
  }
})
