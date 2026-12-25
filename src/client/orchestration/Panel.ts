// The 编排 (orchestration) page for the right Sidebar.
//
// agy's Orchestrator runs two seats inside one conversation — a planner that
// writes the plan and an executor that does the work — and switches between them
// mid-turn. The ACP stream says nothing about that: DSH used to show one flat run
// of identical tool cards with no hint that a different model had taken over.
// This page is the missing view: which seats are running, what the planner
// planned, the agent's own checklist, the subagents (merged out of the header
// popover), the tool flow stamped with its seat, and the real context window.

import { uiIcon } from '../icons.ts'
import { renderInline, renderMarkdown } from '../markdown.ts'
import { h, useEffect, useState } from '../react.ts'
import { useOrchestration } from './data.ts'
import { contextPercent, formatDuration, formatTokens } from './format.ts'
import type {
  BackgroundTaskItem,
  OrchestrationContext,
  OrchestrationSeat,
  OrchestrationSnapshot,
  OrchestrationStep,
  OrchestrationTodo,
  SeatRole,
  SubagentItem,
} from './types.ts'

const TEXT = 'var(--agy-text-primary)'
const MUTED = 'var(--agy-text-secondary)'
const CARD = 'var(--agy-bg-card)'
const BORDER = 'var(--agy-border-card)'
const PLANNER = '#8b5cf6'
const EXECUTOR = '#10b981'

const label: Record<SeatRole, string> = { planner: 'planner', executor: 'executor', unknown: 'seat' }

function seatColor(role: SeatRole): string {
  if (role === 'planner') return PLANNER
  if (role === 'executor') return EXECUTOR
  return MUTED
}

function section(title: string, extra: unknown, children: unknown[]): unknown {
  return h(
    'section',
    { style: { display: 'flex', flexDirection: 'column', gap: '6px', padding: '10px 12px', borderBottom: '1px solid ' + BORDER } },
    h(
      'div',
      { style: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '11px', letterSpacing: '0.06em', textTransform: 'uppercase', color: MUTED } },
      h('span', { style: { fontWeight: 600 } }, title),
      extra === undefined || extra === null ? null : h('span', { style: { marginLeft: 'auto' } }, extra),
    ),
    ...children,
  )
}

function chip(text: string, color: string, filled = false): unknown {
  return h(
    'span',
    {
      style: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '4px',
        padding: '0 6px',
        height: '16px',
        borderRadius: '8px',
        fontSize: '10px',
        fontWeight: 600,
        lineHeight: '16px',
        whiteSpace: 'nowrap',
        color: filled ? '#fff' : color,
        background: filled ? color : 'transparent',
        border: '1px solid ' + (filled ? color : color),
        opacity: filled ? 1 : 0.9,
      },
      title: text,
    },
    text,
  )
}

function seatRow(seat: OrchestrationSeat): unknown {
  const color = seatColor(seat.role)
  const seatRowStyle = {
        display: 'flex',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: '6px 8px',
        padding: '6px 8px',
        borderRadius: '6px',
        background: CARD,
        border: '1px solid ' + BORDER,
        borderLeft: '3px solid ' + color,
      }
  return h(
    'div',
    {
      style: seatRowStyle,
    },
    chip(label[seat.role], color, true),
    h('span', { style: { color: TEXT, fontSize: '12px', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: seat.model }, seat.short || seat.model || '—'),
    h(
      'span',
      { style: { marginLeft: 'auto', display: 'flex', gap: '8px', fontSize: '11px', color: MUTED, whiteSpace: 'nowrap' } },
      h('span', { title: 'calls this turn' }, String(seat.calls) + '×'),
      h('span', { title: 'last prompt tokens (cache read)' }, formatTokens(seat.contextTokens) + (seat.cacheReadTokens !== undefined ? ' (' + formatTokens(seat.cacheReadTokens) + ' cache)' : '')),
      h('span', { title: '本轮累计 token（输入 ↑ / 输出 ↓），不是当前上下文占用' }, '↑' + formatTokens(seat.inputTokens) + ' ↓' + formatTokens(seat.outputTokens)),
    ),
  )
}

function statusDot(active: boolean, color: string, size = 7, title?: string): unknown {
  return h('span', {
    className: active ? 'agy-live-dot' : undefined,
    title,
    style: {
      display: 'inline-block',
      width: `${size}px`,
      height: `${size}px`,
      borderRadius: '50%',
      flexShrink: 0,
      boxSizing: 'border-box',
      ...(active
        ? { background: color }
        : { border: `1.5px solid ${color}`, background: 'transparent' }),
    },
  })
}

function todoIcon(state: OrchestrationTodo['state']): unknown {
  if (state === 'done') return uiIcon('check', 11, EXECUTOR)
  if (state === 'in_progress') return uiIcon('play', 10, PLANNER)
  return statusDot(false, MUTED, 8)
}

function todoRow(todo: OrchestrationTodo): unknown {
  return h(
    'div',
    { style: { display: 'flex', gap: '6px', fontSize: '12px', alignItems: 'center', color: todo.state === 'done' ? MUTED : TEXT } },
    h('span', { style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: '12px', flex: '0 0 12px' } }, todoIcon(todo.state)),
    h('span', { style: { textDecoration: todo.state === 'done' ? 'line-through' : 'none', minWidth: 0 } }, renderInline(todo.text)),
  )
}

function subagentRow(item: SubagentItem, now: number): unknown {
  const color = item.running ? EXECUTOR : MUTED
  return h(
    'div',
    { style: { display: 'flex', gap: '6px', fontSize: '12px', alignItems: 'center', color: TEXT } },
    h('span', { style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: '12px', flex: '0 0 12px' } }, statusDot(item.running, color, 6, item.running ? 'running' : (item.state ?? 'done'))),
    h('span', { style: { fontWeight: 600 } }, item.role || item.typeName || 'subagent'),
    h('span', { style: { color: MUTED, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }, title: item.lastAction }, item.lastAction),
    h('span', { style: { color: MUTED, whiteSpace: 'nowrap', fontSize: '11px' } }, formatDuration(Math.max(0, (item.running ? now : item.lastAt) - item.startedAt))),
  )
}

function stepRow(step: OrchestrationStep, now: number, last: boolean): unknown {
  const color = seatColor(step.seat)
  const active = step.state === 'ACTIVE'
  const failed = step.state === 'ERROR'
  const end = step.endedAt ?? (active ? now : undefined)
  const seatTip = label[step.seat] + (step.model !== undefined ? ' · ' + step.model : '')
  const indicator = active
    ? statusDot(true, color, 6, seatTip)
    : failed
      ? uiIcon('x', 10, '#ef4444')
      : h('span', {
          title: seatTip,
          style: { display: 'inline-block', width: '5px', height: '5px', borderRadius: '50%', background: color, opacity: 0.85 },
        })
  return h(
    'div',
    {
      style: {
        display: 'flex',
        gap: '6px',
        alignItems: 'center',
        fontSize: '12px',
        padding: '2px 0',
        borderBottom: last ? 'none' : '1px dashed ' + BORDER,
        opacity: step.state === 'CANCELED' ? 0.5 : 1,
      },
    },
    h('span', { style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: '10px', flex: '0 0 10px' }, title: seatTip }, indicator),
    h('span', { style: { fontFamily: 'ui-monospace, monospace', fontSize: '11px', color: failed ? '#ef4444' : TEXT, whiteSpace: 'nowrap' } }, step.tool),
    h('span', { style: { color: MUTED, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }, title: step.brief }, step.brief),
    end === undefined ? null : h('span', { style: { color: MUTED, fontSize: '11px', whiteSpace: 'nowrap' } }, formatDuration(end - step.startedAt)),
  )
}

function backgroundRow(task: BackgroundTaskItem): unknown {
  const tail = task.lines.slice(-6)
  return h(
    'div',
    { style: { display: 'flex', flexDirection: 'column', gap: '2px', padding: '2px 0' } },
    h(
      'div',
      { style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px' } },
      uiIcon('terminal', 11, MUTED),
      h('span', { style: { fontFamily: 'ui-monospace, monospace', fontSize: '11px', color: TEXT } }, task.taskId),
      task.skipped > 0
        ? h('span', { style: { fontSize: '10px', color: MUTED } }, '（跳过 ' + task.skipped + ' 行）')
        : null,
      h('span', { style: { marginLeft: 'auto', fontSize: '10px', color: MUTED } }, task.lines.length + ' 行'),
    ),
    h(
      'div',
      {
        style: {
          fontFamily: 'ui-monospace, monospace',
          fontSize: '11px',
          color: MUTED,
          whiteSpace: 'pre',
          overflowX: 'auto',
          lineHeight: 1.45,
          maxHeight: '132px',
        },
      },
      tail.join('\n'),
    ),
  )
}

function contextBar(context: OrchestrationContext, seats: OrchestrationSeat[]): unknown {
  const used = context.used
  const size = context.size
  const pct = contextPercent(used, size)
  const hot = pct !== undefined && pct >= 80
  const owner = context.seat === undefined || context.seat === 'unknown'
    ? '最近一次内部调用'
    : (context.seat === 'planner' ? 'planner 最近一次调用' : 'executor 最近一次调用')
  // Per-seat prompt occupancy: each seat reports its own context on every
  // PLANNER_RESPONSE, which is the only per-seat figure that exists at all.
  const rows = seats
    .filter(seat => seat.contextTokens !== undefined && seat.contextTokens > 0)
    .map(seat => h(
      'div',
      { style: { display: 'flex', alignItems: 'baseline', gap: '6px', fontSize: '11px', color: MUTED } },
      h('span', { style: { color: seatColor(seat.role), fontWeight: 600 } }, label[seat.role]),
      h('span', null, formatTokens(seat.contextTokens) + (seat.cacheReadTokens !== undefined && seat.cacheReadTokens > 0 ? '（命中 ' + formatTokens(seat.cacheReadTokens) + '）' : '')),
      h('span', { style: { marginLeft: 'auto' } }, seat.short),
    ))
  return h(
    'div',
    { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
    h(
      'div',
      { style: { display: 'flex', alignItems: 'baseline', gap: '6px', fontSize: '12px', color: TEXT } },
      h('span', null, formatTokens(used) + ' / ' + formatTokens(size)),
      pct === undefined ? null : h('span', { style: { color: hot ? '#f59e0b' : MUTED } }, pct.toFixed(0) + '%'),
      h('span', { style: { marginLeft: 'auto', fontSize: '11px', color: MUTED } }, 'agy usage_update'),
    ),
    h(
      'div',
      { style: { height: '4px', borderRadius: '2px', background: BORDER, overflow: 'hidden' } },
      h('div', { style: { width: (pct ?? 0) + '%', height: '100%', background: hot ? '#f59e0b' : EXECUTOR } }),
    ),
    h('div', { style: { fontSize: '11px', color: MUTED } }, owner),
    ...rows,
  )
}

/**
 * The planner's own Markdown, clipped to a few lines until expanded.
 *
 * A real component because it owns hook state; the Markdown itself comes from
 * the shared renderer, so headings, lists and code fences read like the chat.
 */
function PlanText(props: { plan: string }): unknown {
  const plan = props.plan
  const [open, setOpen] = useState(false)
  const lines = plan.split(/\r?\n/)
  return h(
    'div',
    { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
    h(
      'div',
      {
        style: {
          padding: '6px 8px',
          borderRadius: '6px',
          background: CARD,
          border: '1px solid ' + BORDER,
          // Collapsed shows the plan's first lines the way it will read when
          // open; expanding only lifts the clip.
          maxHeight: open ? '440px' : '72px',
          overflow: 'auto',
        },
      },
      renderMarkdown(plan),
    ),
    lines.length > 3
      ? h(
          'button',
          {
            type: 'button',
            onClick: () => setOpen((v) => !v),
            style: { alignSelf: 'flex-start', border: 'none', background: 'transparent', color: MUTED, fontSize: '11px', cursor: 'pointer', padding: 0 },
          },
          open ? '收起计划' : '展开完整计划（' + lines.length + ' 行）',
        )
      : null,
  )
}

export interface OrchestrationPanelProps {
  sessionId?: string
  t?: (key: string, params?: Record<string, unknown>) => string
}

/** First-load failure: the host never answered the route, so say so instead of spinning. */
export function OrchestrationUnavailable(props: { onRetry?: () => void } = {}): unknown {
  return h(
    'div',
    { style: { color: MUTED, fontSize: '12px', padding: '16px 12px', lineHeight: 1.6 } },
    '读取编排状态失败：当前运行中的 DSH 宿主没有提供 /plugins/agy-link/orchestration 路由。',
    h('br'),
    '这通常是插件已更新但 DSH 宿主进程仍是旧版本（前端新、宿主旧）。请重启 DSH 或重新加载插件后再打开此页。',
    props.onRetry === undefined
      ? null
      : h('div', { style: { marginTop: '10px' } },
          h('button', {
            type: 'button',
            className: 'agy-btn',
            style: { fontSize: '11px', padding: '2px 10px', cursor: 'pointer' },
            onClick: props.onRetry,
          }, '重试'),
        ),
  )
}

/** The panel body: one session's orchestration, live while a turn streams. */
export function OrchestrationPanel(props: OrchestrationPanelProps): unknown {
  const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
  const { snapshot, loaded, unavailable, refresh } = useOrchestration(sessionId)
  const [now, setNow] = useState(Date.now())
  const live = snapshot?.live === true

  useEffect(() => {
    if (!live) return
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [live])

  const snap: OrchestrationSnapshot | null = snapshot
  const steps = snap?.steps ?? []
  const running = steps.filter((s) => s.state === 'ACTIVE')
  const subagentsRunning = (snap?.subagents ?? []).filter((s) => s.running).length

  const header = h(
    'div',
    { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px 8px', padding: '10px 12px', borderBottom: '1px solid ' + BORDER } },
    statusDot(live, live ? EXECUTOR : MUTED, 7, live ? 'turn streaming' : 'idle'),
    h('span', { style: { color: TEXT, fontSize: '13px', fontWeight: 600 } }, '编排'),
    snap?.mode !== undefined ? chip(snap.mode, PLANNER) : null,
    snap?.title !== undefined ? h('span', { style: { color: MUTED, fontSize: '11px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, snap.title) : null,
    h(
      'span',
      { style: { marginLeft: 'auto', color: MUTED, fontSize: '11px', display: 'flex', gap: '8px' } },
      running.length > 0 ? h('span', { style: { color: PLANNER } }, running.length + ' 运行中') : null,
      subagentsRunning > 0 ? h('span', null, subagentsRunning + ' 子代理') : null,
    ),
  )

  if (!loaded) {
    if (unavailable) return OrchestrationUnavailable({ onRetry: refresh })
    return h('div', { style: { color: MUTED, fontSize: '12px', padding: '16px 12px' } }, '正在读取编排状态…')
  }
  if (snap === null) {
    return h(
      'div',
      { style: { color: MUTED, fontSize: '12px', padding: '16px 12px', lineHeight: 1.6 } },
      '本轮还没有编排数据。',
      h('br'),
      '用 Antigravity 的 Orchestrator 模型发起一轮对话后，这里会显示规划者/执行者席位、计划、检查清单与步骤流。',
    )
  }

  const hasSeats = snap.seats.length > 0
  return h(
    'div',
    { style: { display: 'flex', flexDirection: 'column', height: '100%', overflowY: 'auto', fontFamily: 'var(--agy-font-family, inherit)' } },
    header,
    hasSeats
      ? section('席位', h('span', { style: { fontSize: '10px' } }, snap.seats.length + ' 个'), snap.seats.map(seatRow))
      : section('席位', undefined, [
          h('div', { style: { color: MUTED, fontSize: '12px', lineHeight: 1.6 } }, '当前是单模型会话（未启用 Orchestrator），因此没有席位切换。'),
        ]),
    snap.plan !== undefined ? section('计划', undefined, [h(PlanText, { plan: snap.plan.text })]) : null,
    snap.todos.length > 0
      ? section('待办', h('span', { style: { fontSize: '10px' } }, snap.todos.filter((x) => x.state === 'done').length + '/' + snap.todos.length), snap.todos.map(todoRow))
      : null,
    snap.subagents.length > 0 ? section('子代理', h('span', { style: { fontSize: '10px' } }, String(snap.subagents.length)), snap.subagents.map((s) => subagentRow(s, now))) : null,
    snap.background.length > 0
      ? section('后台任务', h('span', { style: { fontSize: '10px' } }, String(snap.background.length)), snap.background.map((b) => backgroundRow(b)))
      : null,
    steps.length > 0
      ? section('步骤流', h('span', { style: { fontSize: '10px' } }, String(steps.length)), steps.map((s, i) => stepRow(s, now, i === steps.length - 1)))
      : null,
    section('本轮用量', undefined, [
      contextBar(snap.context, snap.seats),
    ]),
  )
}

/** The tab's title row (rendered by the Sidebar's tab strip). */
export function OrchestrationTabTitle(): unknown {
  return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px' } }, uiIcon('workflow', 13, PLANNER), h('span', null, '编排'))
}

