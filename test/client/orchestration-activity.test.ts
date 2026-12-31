import '../helpers/client-render.ts'
// The 编排 header chip moved into DSH's session panel: the activity must look
// like a native subagent (running while live, goto opens the 编排 page) and
// must not poll /orchestration while swallowed by a hidden toggle.
import assert from 'node:assert/strict'
import test, { afterEach } from 'node:test'
import { setServicesContext } from '../../src/client/services.ts'
import { disposeStatusPolling, publishStatusSnapshot, type StatusPayload } from '../../src/client/status.ts'
import { orchestrationSnapshotSource, resetOrchestrationDataForTests } from '../../src/client/orchestration/data.ts'
import {
  activeOrchestrationSeat,
  buildOrchestrationActivityItems,
  createOrchestrationActivitySource,
  installOrchestrationActivity,
  isOrchestrationActivityAvailable,
  ORCHESTRATION_ACTIVITY_ID,
  ORCHESTRATION_ACTIVITY_ORDER,
  OrchestrationActivityIcon,
} from '../../src/client/orchestration/activity.ts'
import { zh } from '../../src/client/locales.ts'
import type { Translator } from '../../src/client/hooks/useTranslation.ts'
import type { OrchestrationSnapshot } from '../../src/client/orchestration/types.ts'

const t = ((key: string, params?: Record<string, unknown>) => {
  const template = (zh as unknown as Record<string, string>)[key] ?? key
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (_match: string, name: string) => String(params[name] ?? ''))
}) as Translator
const realFetch = globalThis.fetch
const wait = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) })

afterEach(() => {
  disposeStatusPolling()
  resetOrchestrationDataForTests()
  setServicesContext(null)
  publishStatusSnapshot({})
  globalThis.fetch = realFetch
})

const sub = (id: string, running: boolean) => {
  return {
    conversationId: id,
    role: 'Builder',
    typeName: 'builder',
    running,
    lastAction: 'building',
    startedAt: 1_000,
    lastAt: 2_000,
  }
}

function statusWith(
  subs: ReadonlyArray<ReturnType<typeof sub>>,
  over: Partial<StatusPayload> = {},
): StatusPayload {
  const items = subs.map((item) => item)
  return {
    showOrchestration: true,
    ...over,
    subagents: [{ session: 's1', total: items.length, running: items.filter((item) => item.running).length, items }],
  } as unknown as StatusPayload
}

const snapshot = (over: Partial<OrchestrationSnapshot> = {}): OrchestrationSnapshot => {
  return {
    session: 's1',
    conversationId: 'conv-1',
    live: true,
    seats: [
      { role: 'planner', model: 'gemini-pro-orchestrator-neon', short: 'orchestrator neon', calls: 1, inputTokens: 1_000, outputTokens: 200, lastAt: 1 },
      { role: 'executor', model: 'gemini-4-hydrogen', short: 'hydrogen', calls: 2, inputTokens: 3_000, outputTokens: 400, lastAt: 2 },
    ],
    steps: [],
    todos: [],
    context: { at: 1 },
    subagents: [],
    background: [],
    updatedAt: 3,
    ...over,
  }
}

test('activity rows: the 编排 row is running while live and links to the page', () => {
  let opened = 0
  const items = buildOrchestrationActivityItems({
    sessionId: 's1',
    status: statusWith([sub('a', true), sub('b', false)]),
    snapshot: snapshot(),
    unavailable: false,
    enabled: true,
    t,
    openTab: () => { opened += 1 },
  })
  assert.equal(items.length, 2, 'seat row + the one running agy subagent')
  const orchestration = items[0]!
  assert.equal(orchestration.id, 'orchestration')
  assert.equal(orchestration.status, 'running')
  assert.equal(orchestration.text, '执行 · hydrogen')
  assert.equal(orchestration.time, null)
  assert.equal(orchestration.details?.usage?.tokens, 3_400)
  assert.match(orchestration.details?.description?.[0] ?? '', /^2×/)
  const child = items[1]!
  assert.equal(child.id, 'subagent:a')
  assert.equal(child.status, 'running')
  assert.equal(child.text, 'Builder · builder')
  assert.equal(child.time, 1_000)
  orchestration.action?.onClick()
  child.action?.onClick()
  assert.equal(opened, 2, 'both rows navigate to the 编排 page')
  assert.equal(items.some((item) => item.id === 'subagent:b'), false, 'finished agy descriptors stay out of the live list')
})

test('activity rows: the switch and missing sidebar both hide the activity; idle is inactive', () => {
  const base = { sessionId: 's1', unavailable: false, t, openTab: () => true }
  assert.deepEqual(buildOrchestrationActivityItems({ ...base, status: statusWith([]), snapshot: snapshot(), enabled: false }), [])
  assert.deepEqual(buildOrchestrationActivityItems({ ...base, status: statusWith([], { showOrchestration: false }), snapshot: snapshot(), enabled: true }), [])
  const idle = buildOrchestrationActivityItems({ ...base, status: statusWith([]), snapshot: snapshot({ live: false }), enabled: true })
  assert.equal(idle.length, 1)
  assert.equal(idle[0]!.status, 'inactive')
  assert.equal(idle[0]!.text, '规划 · orchestrator neon')
  assert.equal(activeOrchestrationSeat(snapshot())?.role, 'executor')
})

test('activity rows: an unavailable host explains itself and still offers the page', () => {
  const items = buildOrchestrationActivityItems({
    sessionId: 's1',
    status: statusWith([]),
    snapshot: null,
    unavailable: true,
    enabled: true,
    t,
    openTab: () => true,
  })
  assert.equal(items.length, 1)
  assert.equal(items[0]!.status, 'inactive')
  assert.equal(items[0]!.text, '编排')
  assert.match(items[0]!.details?.description?.[0] ?? '', /重启 DSH/)
})

test('activity source: polls only while subscribed and follows showOrchestration live', async () => {
  setServicesContext({ sidebarRight: { openTab: () => true } })
  const urls: string[] = []
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input)
    urls.push(url)
    return { ok: true, status: 200, json: async () => ({ ok: true, orchestration: snapshot() }) }
  }) as typeof fetch

  publishStatusSnapshot(statusWith([sub('a', true)]))
  const source = createOrchestrationActivitySource('s1', t)
  assert.equal(urls.length, 0, 'the activity does not poll before the panel subscribes')
  const off = source.subscribe(() => {})
  await wait(40)
  assert.equal(urls.filter((url) => url.includes('/orchestration')).length, 1)
  assert.equal(source.getSnapshot()[0]!.status, 'running')
  assert.equal(source.getSnapshot().some((item) => item.id === 'subagent:a'), true)
  publishStatusSnapshot(statusWith([sub('a', true)], { showOrchestration: false }))
  assert.deepEqual(source.getSnapshot(), [], 'the switch hides the whole activity')
  off()
})

test('activity source: showOrchestration=false never opens the orchestration route', async () => {
  setServicesContext({ sidebarRight: { openTab: () => true } })
  const urls: string[] = []
  globalThis.fetch = (async (input: unknown) => {
    urls.push(String(input))
    return { ok: true, status: 200, json: async () => ({ ok: true, orchestration: snapshot() }) }
  }) as typeof fetch
  publishStatusSnapshot(statusWith([], { showOrchestration: false }))
  const source = createOrchestrationActivitySource('s1', t)
  const off = source.subscribe(() => {})
  await wait(30)
  assert.equal(urls.filter((url) => url.includes('/orchestration')).length, 0)
  assert.deepEqual(source.getSnapshot(), [])
  off()
})

test('install registers the 编排 activity and its island icon, then releases both', () => {
  const activities: Array<{ id: string; order: number; title: () => string; observe: (sessionId: string) => unknown }> = []
  const slots: Array<Record<string, unknown>> = []
  const cleanups: Array<() => void> = []
  const scope = {
    sessionPanelActivities: {
      register(activity: { id: string; order: number; title: () => string; observe: (sessionId: string) => unknown }) {
        activities.push(activity)
        return () => { activities.length = 0 }
      },
    },
    slots: {
      inject(_name: string, callback: () => () => void) { return callback() },
      register(options: Record<string, unknown>) { slots.push(options); return () => {} },
    },
    effect(fn: () => (() => void) | void) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
  }
  const dispose = installOrchestrationActivity({
    inject(_deps: string[], callback: (s: typeof scope) => void) { callback(scope); return { dispose() { for (const cleanup of cleanups.reverse()) cleanup() } } },
  }, { bind: () => (key: string) => (zh as unknown as Record<string, string>)[key] ?? key })

  assert.equal(isOrchestrationActivityAvailable(), true)
  assert.equal(activities.length, 1)
  assert.equal(activities[0]!.id, ORCHESTRATION_ACTIVITY_ID)
  assert.equal(activities[0]!.order, ORCHESTRATION_ACTIVITY_ORDER)
  assert.equal(activities[0]!.title(), '编排')
  assert.equal(slots.some((entry) => entry.name === 'conversation.session.panel.activity.icon' && entry.key === ORCHESTRATION_ACTIVITY_ID), true)
  dispose()
  assert.equal(activities.length, 0)
  assert.equal(isOrchestrationActivityAvailable(), false)
  assert.equal(slots.length > 0, true)
})

test('activity rows: sparse seats, unknown roles and bare subagents', () => {
  const base = { sessionId: 's1', status: statusWith([]), unavailable: false, enabled: true, t, openTab: () => true }
  const emptySeats = buildOrchestrationActivityItems({ ...base, snapshot: snapshot({ live: false, seats: [] }) })
  assert.equal(emptySeats[0]!.text, '编排')
  const unknown = buildOrchestrationActivityItems({
    ...base,
    snapshot: snapshot({ live: true, seats: [{ role: 'unknown', model: '', short: '', calls: 1, inputTokens: 0, outputTokens: 0, lastAt: 0 }] }),
  })
  assert.equal(unknown[0]!.text, '模型')
  const modelOnly = buildOrchestrationActivityItems({
    ...base,
    snapshot: snapshot({ live: false, seats: [{ role: 'planner', model: 'fallback-model', short: '', calls: 1, inputTokens: 0, outputTokens: 0, lastAt: 0 }] }),
  })
  assert.equal(modelOnly[0]!.text, '规划 · fallback-model')
  const sparse = buildOrchestrationActivityItems({
    ...base,
    status: statusWith([{ conversationId: 'bare', role: 'Solo', typeName: '', running: true, lastAction: '', startedAt: 5, lastAt: 6 }]),
    snapshot: snapshot({ live: false, seats: [] }),
  })
  assert.equal(sparse.length, 2)
  assert.equal(sparse[1]!.text, 'Solo')
  assert.equal(sparse[1]!.details, undefined)
  const other = buildOrchestrationActivityItems({ ...base, sessionId: 'other', status: statusWith([sub('x', true)]), snapshot: null })
  assert.equal(other.length, 1)
  const noStatus = buildOrchestrationActivityItems({ ...base, status: null, snapshot: null })
  assert.equal(noStatus[0]!.text, '编排')
})

test('activity icon renders the 16px workflow glyph', () => {
  const icon = OrchestrationActivityIcon() as { props?: { width?: number } }
  assert.equal(icon.props?.width, 16)
})

test('activity source follows locale revisions and unsubscribes from locale', async () => {
  setServicesContext({ sidebarRight: { openTab: () => true } })
  globalThis.fetch = (async () => {
    return { ok: true, status: 200, json: async () => ({ ok: true, orchestration: snapshot() }) }
  }) as unknown as typeof fetch
  publishStatusSnapshot(statusWith([]))
  let revision = 0
  const listeners = new Set<() => void>()
  const locale = {
    getSnapshot: () => ({ revision }),
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  const source = createOrchestrationActivitySource('s1', t, locale)
  const off = source.subscribe(() => {})
  await wait(30)
  const before = source.getSnapshot()
  revision = 1
  for (const listener of listeners) listener()
  assert.notEqual(source.getSnapshot(), before)
  off()
  assert.equal(listeners.size, 0)
})

test('activity source stays empty without a right sidebar', async () => {
  setServicesContext({})
  const urls: string[] = []
  globalThis.fetch = (async (input: unknown) => {
    urls.push(String(input))
    return { ok: true, status: 200, json: async () => ({}) }
  }) as typeof fetch
  publishStatusSnapshot(statusWith([sub('a', true)]))
  const source = createOrchestrationActivitySource('s1', t)
  const off = source.subscribe(() => {})
  await wait(10)
  assert.deepEqual(source.getSnapshot(), [])
  assert.equal(urls.length, 0)
  off()
})

test('install handles missing hosts, throwing registrations and fallback scope cleanup', () => {
  const locale = { bind: () => (key: string) => key }
  const noop = installOrchestrationActivity({}, locale)
  noop()
  const noService = installOrchestrationActivity({
    inject: (_deps: string[], callback: (scope: Record<string, unknown>) => void) => {
      callback({})
      return { dispose: () => undefined }
    },
  }, locale)
  noService()
  const warnings: unknown[][] = []
  const originalWarn = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args) }
  try {
    const throwing = installOrchestrationActivity({
      inject: (_deps: string[], callback: (scope: Record<string, unknown>) => void) => {
        callback({
          sessionPanelActivities: { register: () => { throw new Error('duplicate') } },
        })
        return { dispose: () => undefined }
      },
    }, locale)
    assert.equal(isOrchestrationActivityAvailable(), false)
    throwing()
    const exploding = installOrchestrationActivity({ inject: () => { throw new Error('boom') } }, locale)
    exploding()
    assert.equal(warnings.length >= 2, true)
  } finally {
    console.warn = originalWarn
  }
})

test('install without scope.effect keeps fallback cleanup and tolerates missing slots', () => {
  let registered = 0
  const scope = {
    sessionPanelActivities: {
      register: () => {
        registered += 1
        return () => undefined
      },
    },
  }
  const dispose = installOrchestrationActivity({
    inject: (_deps: string[], callback: (scope: unknown) => void) => {
      callback(scope)
      return undefined
    },
  }, { bind: () => (key: string) => key })
  assert.equal(registered, 1)
  assert.equal(isOrchestrationActivityAvailable(), true)
  dispose()
  assert.equal(isOrchestrationActivityAvailable(), false)
})

test('install tolerates a slot registry whose inject returns nothing', () => {
  const cleanups: Array<() => void> = []
  const scope = {
    sessionPanelActivities: { register: () => () => undefined },
    slots: {
      inject: (_name: string, callback: () => () => void) => {
        callback()
        return undefined
      },
      register: () => () => undefined,
    },
    effect: (fn: () => (() => void) | void) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
  }
  const dispose = installOrchestrationActivity({
    inject: (_deps: string[], callback: (scope: unknown) => void) => {
      callback(scope)
      return { dispose: () => undefined }
    },
  }, { bind: () => (key: string) => key })
  assert.equal(isOrchestrationActivityAvailable(), true)
  for (const cleanup of cleanups) cleanup()
  dispose()
  assert.equal(isOrchestrationActivityAvailable(), false)
})

test('orchestration snapshot source does not leak another session state', () => {
  const ghost = orchestrationSnapshotSource('ghost')
  assert.equal(ghost.getSnapshot(), null)
  assert.equal(ghost.isUnavailable(), false)
})
