// Session-panel integration for the 编排 entry.
//
// The old header chip was a plugin-owned pill next to DSH's native subagent
// control. DSH's session panel already has one shared "session island" for work
// in progress and a per-session activity list, so the orchestration entry now
// joins that surface: while an agy turn is live (or an agy subagent runs) the
// island shows the 编排 icon/count and the panel lists the same rows native
// subagents get. Hosts without the activity service keep the old chip.
import { uiIcon } from '../icons.ts'
import { NS } from '../locales.ts'
import type { Translator } from '../hooks/useTranslation.ts'
import { getStatusSnapshot, subscribeStatusSnapshot, type StatusPayload } from '../status.ts'
import { canOpenOrchestrationTab, openOrchestrationTab } from './tab.ts'
import { orchestrationSnapshotSource } from './data.ts'
import { formatTokens } from './format.ts'
import type { OrchestrationSeat, OrchestrationSnapshot, SeatRole } from './types.ts'

/** Activity id used by the session panel and its keyed icon slot. */
export const ORCHESTRATION_ACTIVITY_ID = 'agy-orchestration'
/** After native subagents (200), before experimental sidechat (220). */
export const ORCHESTRATION_ACTIVITY_ORDER = 210

type ActivityStatus = 'running' | 'attention' | 'waiting' | 'done' | 'failed' | 'canceled' | 'inactive'

export interface OrchestrationActivityItem {
  id: string
  status: ActivityStatus
  text: string
  time?: number | null
  action?: { kind: 'goto'; onClick: () => void }
  details?: {
    title?: string
    description?: readonly string[]
    usage?: { tokens?: number; durationMs?: number }
  }
}

export interface OrchestrationActivitySnapshot {
  getSnapshot(): readonly OrchestrationActivityItem[]
  subscribe(listener: () => void): () => void
}

export interface OrchestrationActivityDefinition {
  id: string
  order: number
  title: () => string
  observe: (sessionId: string) => OrchestrationActivitySnapshot
}

/** The seat the old header chip named: executor while live, then planner, then the first seat. */
export function activeOrchestrationSeat(snapshot: OrchestrationSnapshot | null): OrchestrationSeat | undefined {
  if (snapshot === null) return undefined
  const seats = snapshot.seats
  if (snapshot.live) {
    return seats.find((seat) => seat.role === 'executor')
      ?? seats.find((seat) => seat.role === 'planner')
      ?? seats[0]
  }
  return seats[0]
}

function seatRoleLabel(role: SeatRole, t: Translator): string {
  if (role === 'planner') return t('orch.seatPlanner')
  if (role === 'executor') return t('orch.seatExecutor')
  return t('orch.seatUnknown')
}

interface ActivityLocaleSource {
  getSnapshot?: () => { revision?: number }
  subscribe?: (listener: () => void) => () => void
}

export interface OrchestrationActivityItemsInput {
  sessionId: string
  status: StatusPayload | null
  snapshot: OrchestrationSnapshot | null
  unavailable: boolean
  enabled: boolean
  t: Translator
  openTab: () => unknown
}

/**
 * Build the activity rows for one session. The first row is the 编排 entry
 * (running exactly while the agy turn is live); running agy subagents follow
 * as native-subagent-shaped rows. Finished agy descriptors are deliberately
 * left out, matching the old popover (agy keeps them forever).
 */
export function buildOrchestrationActivityItems(input: OrchestrationActivityItemsInput): OrchestrationActivityItem[] {
  const { status, snapshot, unavailable, enabled, t } = input
  if (!enabled || status?.showOrchestration === false) return []
  const open = (): void => { input.openTab() }
  const seat = activeOrchestrationSeat(snapshot)
  const seatText = seat === undefined
    ? t('orch.btn')
    : seatRoleLabel(seat.role, t) + (seat.short !== '' ? ' · ' + seat.short : seat.model !== '' ? ' · ' + seat.model : '')
  const orchestration: OrchestrationActivityItem = {
    id: 'orchestration',
    status: snapshot?.live === true ? 'running' : 'inactive',
    text: seatText,
    time: null,
    action: { kind: 'goto', onClick: open },
  }
  if (unavailable) {
    orchestration.details = { title: t('orch.btn'), description: [t('orch.unavailable')] }
  } else if (seat !== undefined) {
    const tokens = seat.inputTokens + seat.outputTokens
    orchestration.details = {
      title: seatText,
      description: [String(seat.calls) + '× · ↑' + formatTokens(seat.inputTokens) + ' ↓' + formatTokens(seat.outputTokens)],
      usage: { tokens },
    }
  }
  const items: OrchestrationActivityItem[] = [orchestration]
  const subagents = status?.subagents?.find((entry) => entry.session === input.sessionId)?.items ?? []
  for (const sub of subagents) {
    if (!sub.running) continue
    const text = sub.typeName !== '' ? sub.role + ' · ' + sub.typeName : sub.role
    items.push({
      id: 'subagent:' + sub.conversationId,
      status: 'running',
      text,
      time: sub.startedAt,
      action: { kind: 'goto', onClick: open },
      ...(sub.lastAction !== '' ? { details: { title: text, description: [sub.lastAction] } } : {}),
    })
  }
  return items
}

/** Observable snapshot over the shared status store and the orchestration poller. */
export function createOrchestrationActivitySource(sessionId: string, t: Translator, locale?: ActivityLocaleSource): OrchestrationActivitySnapshot {
  const orchestration = orchestrationSnapshotSource(sessionId)
  let cachedStatus: StatusPayload | null | undefined
  let cachedSnapshot: OrchestrationSnapshot | null | undefined
  let cachedUnavailable: boolean | undefined
  let cachedEnabled: boolean | undefined
  let cachedRevision = -1
  let cached: readonly OrchestrationActivityItem[] = []

  return {
    getSnapshot: () => {
      const status = getStatusSnapshot()
      const enabled = canOpenOrchestrationTab(status)
      const snapshot = enabled ? orchestration.getSnapshot() : null
      const unavailable = enabled ? orchestration.isUnavailable() : false
      const revision = locale?.getSnapshot?.()?.revision ?? 0
      if (
        status !== cachedStatus
        || snapshot !== cachedSnapshot
        || unavailable !== cachedUnavailable
        || enabled !== cachedEnabled
        || revision !== cachedRevision
      ) {
        cachedStatus = status
        cachedSnapshot = snapshot
        cachedUnavailable = unavailable
        cachedEnabled = enabled
        cachedRevision = revision
        cached = buildOrchestrationActivityItems({
          sessionId,
          status,
          snapshot,
          unavailable,
          enabled,
          t,
          openTab: openOrchestrationTab,
        })
      }
      return cached
    },
    subscribe: (listener) => {
      let offOrchestration: (() => void) | null = null
      const sync = (): void => {
        const enabled = canOpenOrchestrationTab(getStatusSnapshot())
        if (enabled && offOrchestration === null) {
          offOrchestration = orchestration.subscribe(listener)
        } else if (!enabled && offOrchestration !== null) {
          offOrchestration()
          offOrchestration = null
        }
      }
      const offStatus = subscribeStatusSnapshot(() => {
        sync()
        listener()
      })
      const offLocale = locale?.subscribe?.(listener) ?? null
      sync()
      return () => {
        offStatus()
        if (offOrchestration !== null) offOrchestration()
        if (offLocale !== null) offLocale()
      }
    },
  }
}

/** 16px glyph rendered in the session island's keyed activity icon slot. */
export function OrchestrationActivityIcon(): unknown {
  return uiIcon('workflow', 16)
}

interface SlotRegistryLike {
  inject(name: string, callback: () => () => void): (() => void) | void
  register(options: Record<string, unknown>, component: (props?: unknown) => unknown): () => void
}

interface SessionPanelActivitiesLike {
  register(activity: OrchestrationActivityDefinition): () => void
}

interface ActivityScopeLike {
  sessionPanelActivities?: SessionPanelActivitiesLike
  slots?: SlotRegistryLike
  effect?: (fn: () => (() => void) | void, label?: string) => void
}

interface ActivityHostLike {
  slots?: SlotRegistryLike
  inject?: (deps: string[], callback: (scope: ActivityScopeLike) => unknown) => { dispose?: () => unknown } | void
}

interface LocaleLike {
  bind(namespace: string): (key: never, params?: Record<string, unknown>) => string
  getSnapshot?: () => { revision?: number }
  subscribe?: (listener: () => void) => () => void
}

let available = false
const availabilityListeners = new Set<() => void>()

/** Whether this host accepted the activity; the old header chip stays hidden while it exists. */
export function isOrchestrationActivityAvailable(): boolean {
  return available
}

export function subscribeOrchestrationActivityAvailability(listener: () => void): () => void {
  availabilityListeners.add(listener)
  return () => { availabilityListeners.delete(listener) }
}

function setAvailable(next: boolean): void {
  if (available === next) return
  available = next
  for (const listener of [...availabilityListeners]) listener()
}

function registerActivityIcon(slots: SlotRegistryLike | undefined, disposers: Array<() => void>): void {
  if (slots === undefined || typeof slots.inject !== 'function' || typeof slots.register !== 'function') return
  let dispose: (() => void) | null = null
  const off = slots.inject('conversation.session.panel.activity.icon', () => {
    dispose = slots.register({
      name: 'conversation.session.panel.activity.icon',
      key: ORCHESTRATION_ACTIVITY_ID,
    }, OrchestrationActivityIcon)
    return () => {
      if (dispose !== null) dispose()
      dispose = null
    }
  })
  if (typeof off === 'function') disposers.push(off)
  else disposers.push(() => { if (dispose !== null) dispose(); dispose = null })
}

/**
 * Register the 编排 activity with DSH's session panel when that optional
 * service exists. A missing service is expected on older hosts: the header
 * chip remains the entry there, so this returns a harmless disposer.
 */
export function installOrchestrationActivity(ctx: unknown, locale: LocaleLike): () => void {
  const host = ctx as ActivityHostLike | null
  const t = ((key: never, params?: Record<string, unknown>) => locale.bind(NS)(key, params)) as Translator
  if (host === null || typeof host.inject !== 'function') return () => undefined
  let fiber: { dispose?: () => unknown } | void
  let fallbackCleanup: (() => void) | null = null
  try {
    fiber = host.inject(['sessionPanelActivities'], (scope) => {
      const service = scope.sessionPanelActivities
      if (service === undefined || typeof service.register !== 'function') return
      const install = (): (() => void) => {
        const disposers: Array<() => void> = []
        try {
          const dispose = service.register({
            id: ORCHESTRATION_ACTIVITY_ID,
            order: ORCHESTRATION_ACTIVITY_ORDER,
            title: () => t('orch.activity'),
            observe: (sessionId) => createOrchestrationActivitySource(sessionId, t, locale),
          })
          if (typeof dispose === 'function') disposers.push(dispose)
          setAvailable(true)
        } catch (err) {
          console.warn('[dsh-agy-link] orchestration activity registration failed:', err)
          setAvailable(false)
        }
        registerActivityIcon(scope.slots ?? host.slots, disposers)
        return () => {
          for (const dispose of disposers.reverse()) {
            try { dispose() } catch (err) { console.warn('[dsh-agy-link] orchestration activity cleanup failed:', err) }
          }
          setAvailable(false)
        }
      }
      if (typeof scope.effect === 'function') scope.effect(install, 'agy-link: orchestration activity')
      else fallbackCleanup = install()
    })
  } catch (err) {
    console.warn('[dsh-agy-link] orchestration activity unavailable:', err)
    return () => undefined
  }
  return () => {
    try {
      if (fallbackCleanup !== null) fallbackCleanup()
      if (fiber !== undefined && typeof fiber.dispose === 'function') fiber.dispose()
    } catch (err) { console.warn('[dsh-agy-link] orchestration activity dispose failed:', err) }
  }
}
