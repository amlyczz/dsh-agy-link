import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, appendFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildHandoffJobSpec } from '../../../src/domain/gemini-app/handoff-contract.ts'
import {
  ensureGitExclude,
  prepareHandoffJob,
  watchHandoffJob,
} from '../../../src/runtime/gemini-app/handoff-watcher.ts'

describe('gemini-app handoff watcher', () => {
  it('adds .gemini-handoff/ to .git/info/exclude idempotently without touching .gitignore', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gemini-handoff-git-'))
    try {
      mkdirSync(join(dir, '.git', 'info'), { recursive: true })
      assert.equal(ensureGitExclude(dir), true)
      assert.equal(ensureGitExclude(dir), false)
      const content = readFileSync(join(dir, '.git', 'info', 'exclude'), 'utf8')
      assert.ok(content.includes('.gemini-handoff/'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('resolves gitdir and commondir when .git is a worktree file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gemini-handoff-wt-'))
    try {
      const commonGit = join(dir, 'repo', '.git')
      const worktreeMeta = join(commonGit, 'worktrees', 'wt1')
      const worktreeDir = join(dir, 'wt1')
      mkdirSync(join(commonGit, 'info'), { recursive: true })
      mkdirSync(worktreeMeta, { recursive: true })
      mkdirSync(worktreeDir, { recursive: true })
      writeFileSync(join(worktreeMeta, 'commondir'), '../..\n', 'utf8')
      writeFileSync(join(worktreeDir, '.git'), `gitdir: ${worktreeMeta}\n`, 'utf8')

      assert.equal(ensureGitExclude(worktreeDir), true)
      assert.equal(ensureGitExclude(worktreeDir), false)
      const excludeText = readFileSync(join(commonGit, 'info', 'exclude'), 'utf8')
      assert.ok(excludeText.includes('.gemini-handoff/'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('tails progress.jsonl incrementally and yields final result.md on completion', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gemini-handoff-watch-'))
    try {
      const spec = buildHandoffJobSpec(dir, 'job-watch-1')
      await prepareHandoffJob(spec, '# Task\nAnalyze repository')
      assert.equal(readFileSync(spec.promptFile, 'utf8'), '# Task\nAnalyze repository')

      setTimeout(() => {
        appendFileSync(
          spec.progressFile,
          JSON.stringify({ ts: 1, phase: 'running', deltaText: 'Step 1\n' }) + '\n',
        )
      }, 25)
      setTimeout(() => {
        writeFileSync(spec.resultFile, 'Final summary report', 'utf8')
        appendFileSync(
          spec.progressFile,
          JSON.stringify({ ts: 2, phase: 'completed' }) + '\n',
        )
      }, 60)

      const seen: Array<{ kind: string; text?: string; phase?: string }> = []
      for await (const evt of watchHandoffJob(spec, { pollIntervalMs: 30, idleTimeoutMs: 5000 })) {
        seen.push({
          kind: evt.kind,
          ...(evt.progress?.phase ? { phase: evt.progress.phase } : {}),
          ...(evt.progress?.deltaText ? { text: evt.progress.deltaText } : {}),
          ...(evt.resultMarkdown ? { text: evt.resultMarkdown } : {}),
        })
      }

      assert.ok(seen.some((e) => e.kind === 'progress' && e.text === 'Step 1\n'))
      assert.ok(seen.some((e) => e.kind === 'result' && e.text === 'Final summary report'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
