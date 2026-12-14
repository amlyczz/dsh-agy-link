import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readSessionImage, resolveSessionGoal, resolveSessionPlanMode } from '../../src/host/dsh-session-bridge.ts'

test('readSessionImage rejects oversized disk attachments before reading them', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agy-session-image-cap-'))
  try {
    const huge = join(root, 'huge.bin')
    await writeFile(huge, '')
    await truncate(huge, 21 * 1024 * 1024)
    const ctx = { get: () => undefined } as never
    assert.equal(await readSessionImage(ctx, root, { attachmentId: 'missing', mediaType: 'image/png', path: huge }), null)

    const small = join(root, 'small.bin')
    await writeFile(small, new Uint8Array([1, 2, 3]))
    const smallData = await readSessionImage(ctx, root, { attachmentId: 'missing', mediaType: 'image/png', path: small })
    assert.deepEqual(Array.from(smallData ?? []), [1, 2, 3])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('resolveSessionGoal tracks edit operations and resolveSessionPlanMode tracks plan state', () => {
  const goalEvents = [
    { type: 'goal/change', data: { kind: 'goal/change', operation: 'set', goal: { id: 'g1', revision: 1, phase: 'active' } } },
    { type: 'goal/change', data: { kind: 'goal/change', operation: 'edit', goal: { id: 'g1', revision: 2, phase: 'paused' } } },
    { type: 'goal/change', data: { kind: 'goal/change', operation: 'resume', goal: { id: 'g1', revision: 3, phase: 'active' } } },
    { type: 'goal/change', data: { kind: 'goal/change', operation: 'edit', goal: { id: 'g1', revision: 4, phase: 'paused' } } },
  ]
  const ctxGoal = {
    get: (k: string) => (k === 'sessions' ? { get: () => ({ snapshotEvents: () => goalEvents }) } : undefined),
  } as never
  // Latest edit had phase: 'paused' -> must NOT report active armed goal from earlier 'resume'
  assert.equal(resolveSessionGoal(ctxGoal, 's1'), null)

  const activeEditEvents = [
    { type: 'goal/change', data: { kind: 'goal/change', operation: 'set', goal: { id: 'g1', revision: 1, phase: 'active' } } },
    { type: 'goal/change', data: { kind: 'goal/change', operation: 'edit', goal: { id: 'g1', revision: 2, phase: 'active' } } },
  ]
  const ctxGoalActive = {
    get: (k: string) => (k === 'sessions' ? { get: () => ({ snapshotEvents: () => activeEditEvents }) } : undefined),
  } as never
  assert.deepEqual(resolveSessionGoal(ctxGoalActive, 's1'), { goalId: 'g1', revision: 2 })

  const planCtx = {
    get: (k: string) => {
      if (k === 'agents') {
        return {
          get: (id: unknown) =>
            id === 'pending-on' || id === 'active-only' || id === 'active-stable' || id === 'off' ? { id } : undefined,
        }
      }
      if (k === 'planMode') {
        return {
          get: (agent: { id: string }) =>
            agent.id === 'pending-on'
              ? { active: false, pending: true }
              : agent.id === 'active-only'
                ? { active: true }
                : agent.id === 'active-stable'
                  ? { active: true, pending: false }
                  : { active: false, pending: false },
        }
      }
      return undefined
    },
  } as never
  assert.equal(resolveSessionPlanMode(planCtx, 'pending-on'), true)
  assert.equal(resolveSessionPlanMode(planCtx, 'active-only'), true)
  assert.equal(resolveSessionPlanMode(planCtx, 'active-stable'), true, 'stable active plan mode must not be masked by pending:false (issue #319)')
  assert.equal(resolveSessionPlanMode(planCtx, 'off'), false)
  assert.equal(resolveSessionPlanMode(planCtx, 'missing'), undefined)
})
