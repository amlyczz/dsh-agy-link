// Issue #390: DSH's built-in worktree switches a session's workspace through
// the workingDirectory service without changing session.header.cwd. The plugin
// must resolve the live working directory first and keep header.cwd as fallback.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { handleSession } from '../../src/host/commands/session.ts'
import { resolveSessionWorkspace } from '../../src/host/commands/slash-context.ts'
import { collectSessionCwds, sessionWorkingCwd } from '../../src/host/dsh-session-bridge.ts'
import { resolveBtwContextSnapshot } from '../../src/host/host-aux-runners.ts'
import { createHostServices } from '../../src/host/services.ts'
import { defaultConfig } from '../../src/common/types.ts'

test('sessionWorkingCwd prefers the live workingDirectory service over header.cwd', () => {
  const session = { id: 's1', header: { cwd: '/repo/main' } }
  const sessions = { get: (id: unknown) => (id === 's1' ? session : undefined) }
  const ctx = {
    get: (key: string) =>
      key === 'workingDirectory' ? { get: (s: unknown) => (s === session ? '/repo/worktrees/feature' : undefined) } : undefined,
  }
  assert.equal(sessionWorkingCwd(ctx, sessions, 's1'), '/repo/worktrees/feature')
  // Service absent or returning nothing falls back to the legacy header path.
  assert.equal(sessionWorkingCwd({ get: () => undefined }, sessions, 's1'), '/repo/main')
  assert.equal(sessionWorkingCwd(undefined, sessions, 's1'), '/repo/main')
  assert.equal(sessionWorkingCwd({ get: () => { throw new Error('not injected') } }, sessions, 's1'), '/repo/main')
})

test('sessionWorkingCwd accepts object-shaped workingDirectory results', () => {
  const session = { id: 's2', header: { cwd: '/repo/main' } }
  const sessions = { get: () => session }
  const ctx = { get: () => ({ get: () => ({ cwd: '/repo/worktrees/obj' }) }) }
  assert.equal(sessionWorkingCwd(ctx, sessions, 's2'), '/repo/worktrees/obj')
})

test('collectSessionCwds includes live workingDirectory paths and header fallbacks', () => {
  const a = { id: 'a', header: { cwd: '/repo/a' } }
  const b = { id: 'b', header: { cwd: '/repo/b' } }
  const sessions = { list: () => [a, b, { header: {} }] }
  const ctx = {
    get: (key: string) =>
      key === 'workingDirectory' ? { get: (s: unknown) => (s === a ? '/repo/worktrees/a' : undefined) } : undefined,
  }
  assert.deepEqual(collectSessionCwds(sessions, ctx), ['/repo/a', '/repo/worktrees/a', '/repo/b'])
})

test('host activeCwds uses the workingDirectory service when mounted', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-390-cwds-'))
  const saved = { ...process.env }
  try {
    process.env.HOME = root; process.env.USERPROFILE = root; process.env.DSH_HOME = root; process.env.DSH_STATE_DIR = root
    const session = { id: 's1', header: { cwd: '/repo/main' } }
    const sessions = { get: (id: unknown) => (id === 's1' ? session : undefined), list: () => [session] }
    const ctx = {
      get: (key: string) => {
        if (key === 'sessions') return sessions
        if (key === 'workingDirectory') return { get: (s: unknown) => (s === session ? '/repo/worktrees/w1' : undefined) }
        return undefined
      },
    }
    const services = createHostServices(ctx as never, {})
    assert.ok(services.activeCwds().includes('/repo/worktrees/w1'))
    assert.equal(services.sessionWorkspace('s1'), '/repo/worktrees/w1')
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]
    for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v
    rmSync(root, { recursive: true, force: true })
  }
})

test('btw, slash-context, and /agy session info prefer live sessionWorkspace over stale header.cwd', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-390-aux-'))
  const wtDir = join(dir, 'worktree')
  const mainDir = join(dir, 'main')
  try {
    const session = { id: 's-wt', header: { cwd: mainDir } }
    const sessions = { get: (id: unknown) => (id === 's-wt' ? session : undefined) }
    const cfg = defaultConfig()
    const snap = resolveBtwContextSnapshot({
      cfg: () => cfg,
      sessions: () => sessions,
      sessionWorkspace: (id) => (id === 's-wt' ? wtDir : undefined),
      activeRun: () => undefined,
      sessionId: 's-wt',
    })
    assert.equal(snap.workspaceRoot, wtDir)

    const deps = {
      cfg: () => cfg,
      sessions: () => sessions,
      sessionWorkspace: (id: string) => (id === 's-wt' ? wtDir : undefined),
      store: () => ({ all: () => ({}) }),
    }
    const ctx = {
      sub: 'session',
      arg: 'info',
      parts: ['session', 'info'],
      raw: 'session info',
      invocation: { agent: { id: 's-wt', session } },
    }
    assert.equal(resolveSessionWorkspace(deps as never, ctx as never), wtDir)
    const info = handleSession(deps as never, ctx as never)
    assert.match(info.text ?? '', new RegExp(wtDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
