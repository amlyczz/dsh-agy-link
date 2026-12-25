// DSH v0.4.0-alpha.1 multi-folder workspace environments: resolve extra
// directories from `environment/change` events and `workspaceRegistry.environments`,
// and surface them in `activeCwds()` without leaking main checkouts into worktrees.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { collectSessionCwds, sessionWorkspaceDirs } from '../../src/host/dsh-session-bridge.ts'
import { createHostServices } from '../../src/host/services.ts'
import { sandboxEnv } from '../helpers/sandbox-env.ts'

test('sessionWorkspaceDirs reads workspaceRegistry.environments in order and excludes header/live cwd', () => {
  const session = { id: 's1', header: { cwd: '/repo/main' } }
  const sessions = { get: (id: unknown) => (id === 's1' ? session : undefined) }
  const ctx = {
    get: (key: string) => {
      if (key === 'workingDirectory') return { get: () => '/repo/main' }
      if (key === 'workspaceRegistry') {
        return {
          resolveBySession: (id: unknown) => (id === 's1' ? { defaultEnvironmentId: 'env-1' } : undefined),
          environments: {
            get: (id: unknown) => (id === 'env-1'
              ? {
                resources: [
                  { kind: 'dir', path: '/repo/main' },
                  { kind: 'dir', path: '/repo/shared' },
                  { kind: 'dir', path: '/repo/docs' },
                  { kind: 'dir', path: '/repo/shared' },
                  { kind: 'other', path: '/repo/ignored' },
                ],
              }
              : undefined),
          },
        }
      }
      return undefined
    },
  }
  assert.deepEqual(sessionWorkspaceDirs(ctx, sessions, 's1'), ['/repo/shared', '/repo/docs'])
})

test('sessionWorkspaceDirs prefers the latest environment/change event and preserves worktree isolation', () => {
  const session = {
    id: 's2',
    header: { cwd: '/repo/main' },
    snapshotEvents: () => [
      { type: 'environment/change', data: { id: 'env-old' } },
      { type: 'environment/change', data: { id: 'env-new' } },
    ],
  }
  const sessions = { get: () => session }
  const ctx = {
    get: (key: string) => {
      if (key === 'workingDirectory') return { get: () => '/repo/worktrees/feat' }
      if (key === 'workspaceRegistry') {
        return {
          resolveBySession: () => ({ defaultEnvironmentId: 'env-fallback' }),
          environments: {
            get: (id: unknown) => (id === 'env-new'
              ? {
                resources: [
                  { kind: 'dir', path: '/repo/main' },
                  { kind: 'dir', path: '/repo/worktrees/feat' },
                  { kind: 'dir', path: '/repo/docs' },
                ],
              }
              : undefined),
          },
        }
      }
      return undefined
    },
  }
  // Excludes both header.cwd (/repo/main) and live worktree cwd, matching dsh-session-environment.
  assert.deepEqual(sessionWorkspaceDirs(ctx, sessions, 's2'), ['/repo/docs'])
})

test('sessionWorkspaceDirs inherits parent environment for subagents without environment/change', () => {
  const parent = {
    id: 'parent-1',
    header: { cwd: '/repo/main' },
    snapshotEvents: () => [{ type: 'environment/change', data: { id: 'env-parent' } }],
  }
  const child = {
    id: 'child-1',
    header: { cwd: '/repo/main', origin: 'subagent', parentSession: 'parent-1' },
  }
  const sessions = {
    get: (id: unknown) => (id === 'parent-1' ? parent : id === 'child-1' ? child : undefined),
  }
  const ctx = {
    get: (key: string) => key === 'workspaceRegistry'
      ? {
        resolveBySession: () => undefined,
        environments: {
          get: (id: unknown) => (id === 'env-parent'
            ? { resources: [{ kind: 'dir', path: '/repo/main' }, { kind: 'dir', path: '/repo/lib' }] }
            : undefined),
        },
      }
      : undefined,
  }
  assert.deepEqual(sessionWorkspaceDirs(ctx, sessions, 'child-1'), ['/repo/lib'])
})

test('sessionWorkspaceDirs returns empty array when workspaceRegistry or environments is absent or throws', () => {
  const session = { id: 's3', header: { cwd: '/repo/main' } }
  const sessions = { get: () => session }
  assert.deepEqual(sessionWorkspaceDirs(undefined, sessions, 's3'), [])
  assert.deepEqual(sessionWorkspaceDirs({ get: () => undefined }, sessions, 's3'), [])
  assert.deepEqual(sessionWorkspaceDirs({ get: () => ({ resolveBySession: () => ({}) }) }, sessions, 's3'), [])
  assert.deepEqual(sessionWorkspaceDirs({ get: () => { throw new Error('not mounted') } }, sessions, 's3'), [])
})

test('collectSessionCwds and host activeCwds include multi-folder workspace environment directories', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-multi-ws-'))
  const restore = sandboxEnv(root)
  try {
    const session = { id: 's1', header: { cwd: '/repo/main' } }
    const sessions = { get: (id: unknown) => (id === 's1' ? session : undefined), list: () => [session] }
    const ctx = {
      get: (key: string) => {
        if (key === 'sessions') return sessions
        if (key === 'workingDirectory') return { get: () => '/repo/main' }
        if (key === 'workspaceRegistry') {
          return {
            resolveBySession: () => ({ defaultEnvironmentId: 'env-1' }),
            environments: {
              get: () => ({
                resources: [
                  { kind: 'dir', path: '/repo/main' },
                  { kind: 'dir', path: '/repo/extra-a' },
                  { kind: 'dir', path: '/repo/extra-b' },
                ],
              }),
            },
          }
        }
        return undefined
      },
    }
    assert.deepEqual(collectSessionCwds(sessions, ctx), ['/repo/main', '/repo/extra-a', '/repo/extra-b'])
    const services = createHostServices(ctx as never, {})
    assert.deepEqual(services.activeCwds(), ['/repo/main', '/repo/extra-a', '/repo/extra-b'])
  } finally {
    restore()
    rmSync(root, { recursive: true, force: true })
  }
})
