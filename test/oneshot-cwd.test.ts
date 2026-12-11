import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { resolveExistingSpawnCwd } from '../src/host/oneshot-files.ts'
import { resolveSessionWorkspace } from '../src/host/commands/slash-context.ts'
import type { CommandContext, CommandDeps } from '../src/host/commands/shared.ts'

test('resolveExistingSpawnCwd preserves trailing-space directories and falls back safely on missing dirs', () => {
  const base = mkdtempSync(join(tmpdir(), 'agy-cwd-test-'))
  try {
    const trailingSpaceDir = join(base, 'shop ')
    const normalDir = join(base, 'normal')
    const missingDir = join(base, 'does-not-exist')
    mkdirSync(trailingSpaceDir)
    mkdirSync(normalDir)

    assert.equal(resolveExistingSpawnCwd(trailingSpaceDir, normalDir), trailingSpaceDir)
    assert.equal(resolveExistingSpawnCwd(`${normalDir} `, undefined), normalDir)
    assert.equal(resolveExistingSpawnCwd(missingDir, normalDir), normalDir)
    assert.equal(resolveExistingSpawnCwd(missingDir, join(base, 'also-missing')), undefined)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('resolveSessionWorkspace preserves existing session cwd with trailing space', () => {
  const base = mkdtempSync(join(tmpdir(), 'agy-ws-test-'))
  try {
    const trailingSpaceDir = join(base, 'project ')
    mkdirSync(trailingSpaceDir)
    const deps = {
      cfg: () => ({ workspaceRoot: '' }),
      sessions: () => undefined,
    } as unknown as CommandDeps
    const ctx = {
      invocation: {
        agent: {
          id: 'sess-1',
          session: { header: { cwd: trailingSpaceDir } },
        },
      },
    } as unknown as CommandContext

    assert.equal(resolveSessionWorkspace(deps, ctx), trailingSpaceDir)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
