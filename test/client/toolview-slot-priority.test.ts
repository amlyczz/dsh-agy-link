// The `tool.call.toolview` keyed slot allows ONE entry per (key, priority):
// registering a second one throws, and for a keyed slot the LOWEST priority
// renders. The host's own `SourceCodeRow` registers `run_code` at the default
// priority 0, so our registration at 0 collided — and when the host registered
// second, the throw landed inside the host's generator, which has no catch:
// an uncaught error on every page load and its next row (`cua_run_code`) never
// registered (issue #246).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installAgyToolView } from '../../src/client/toolview/register.ts'

interface Registered {
  opts: { name: string; key?: string; id?: string; priority?: number }
  component: unknown
}

function makeCtx(failKeys: string[] = []): { ctx: Parameters<typeof installAgyToolView>[0]; registered: Registered[]; state: { disposed: number; dispose?: () => void } } {
  const registered: Registered[] = []
  const state: { disposed: number; dispose?: () => void } = { disposed: 0 }
  const ctx = {
    slots: {
      inject: (_name: string, register: () => () => void) => {
        state.dispose = register()
      },
      register: (opts: Registered['opts'], component: unknown) => {
        if (opts.key !== undefined && failKeys.includes(opts.key)) {
          throw new Error(`keyed slot "tool.call.toolview" already has an entry for key "${opts.key}" at priority ${opts.priority ?? 0}`)
        }
        registered.push({ opts, component })
        return () => {
          state.disposed += 1
        }
      },
    },
  } as unknown as Parameters<typeof installAgyToolView>[0] & { slots: { inject: unknown } }
  return { ctx, registered, state }
}

test('run_code is registered at a priority the host does not use, and it is the one that renders', () => {
  const { ctx, registered } = makeCtx()
  installAgyToolView(ctx)
  const runCode = registered.find((r) => r.opts.key === 'run_code')
  assert.ok(runCode, 'the run_code view must still be registered')
  // The host registers `run_code` at the default (0); a keyed slot needs a
  // distinct priority, and the lowest one renders — so ours must be BELOW 0 to
  // keep owning the code row (the mirror-in-run_code takeover depends on it).
  assert.equal(runCode.opts.priority, -1)
  assert.notEqual(runCode.opts.priority ?? 0, 0)
  const mirror = registered.find((r) => r.opts.key === 'agy_tool')
  assert.ok(mirror, 'the mirror view is unaffected')
})

test('a colliding registration degrades to a warning instead of aborting the other view', () => {
  // Either view can collide with a future host registration: whichever one
  // fails, the other must still register and the failure must be reported.
  for (const [failing, survivor] of [['run_code', 'agy_tool'], ['agy_tool', 'run_code']] as const) {
    const { ctx, registered } = makeCtx([failing])
    const warnings: unknown[] = []
    const prevWarn = console.warn
    console.warn = (...args: unknown[]) => warnings.push(args)
    try {
      installAgyToolView(ctx)
    } finally {
      console.warn = prevWarn
    }
    assert.equal(registered.some((r) => r.opts.key === survivor), true, `${survivor} still registers when ${failing} collides`)
    assert.equal(registered.some((r) => r.opts.key === failing), false)
    assert.equal(warnings.length, 1, 'the collision is reported, not swallowed silently')
  }
})
