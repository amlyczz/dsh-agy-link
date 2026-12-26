// BtwCard — DSH-native dismissible side-question card docked above the composer.
//
// Renders a multi-turn thread inside `.agy-btw-body` (user question bubble,
// collapsible read-only tools, streaming thinking/markdown answer) so follow-up
// questions stay in the active thread instead of replacing the card. The `+ New`
// action explicitly opens a blank new-thread view, and the header pager switches
// only between distinct threads.

import type { BtwEntry, BtwSessionView, BtwThread, BtwToolStep } from '../common/btw-types.ts'
import { win } from './api.ts'
import { BRAND_PATHS } from './brand-icons.ts'
import { BTW_STYLE_ID, injectBtwStyles } from './btw-styles.ts'
import { translateOr } from './i18n-bridge.ts'
import { h, useEffect, useRef, useState } from './react.ts'
import { renderMarkdown } from './translate-card.ts'

export { BTW_STYLE_ID, injectBtwStyles }

export interface BtwCardProps {
  view: BtwSessionView
  t?: (key: string, params?: Record<string, unknown>) => string
  onAsk: (question: string, opts: { followUp: boolean; newThread: boolean; threadId?: string }) => void
  onCancel: () => void
  onDismiss: () => void
  onNavigate: (index: number) => void
}

function tr(propsT: BtwCardProps['t'], key: string, fallback: string, params?: Record<string, unknown>): string {
  if (typeof propsT === 'function') {
    try {
      const val = propsT(key, params)
      if (typeof val === 'string' && val !== '' && val !== key) return val
    } catch {
      // fall through
    }
  }
  return translateOr(key, fallback, params)
}

function formatDuration(ms: number): string {
  if (ms <= 0) return ''
  return (Math.round(ms / 100) / 10).toFixed(1) + 's'
}

function toolGlyph(state: BtwToolStep['state']): string {
  if (state === 'done') return '✓'
  if (state === 'error') return '✕'
  return '⋯'
}

function resolveThreads(view: BtwSessionView): BtwThread[] {
  if (Array.isArray(view.threads) && view.threads.length > 0) return view.threads
  if (Array.isArray(view.entries) && view.entries.length > 0) {
    const first = view.entries[0]!
    const last = view.entries[view.entries.length - 1]!
    return [{
      id: first.id || 'thread-0',
      title: first.question,
      conversationId: last.conversationId ?? null,
      entries: view.entries,
    }]
  }
  return []
}

function renderToolsStrip(
  entry: BtwEntry,
  toolsOpen: boolean,
  onToggle: () => void,
  t: BtwCardProps['t'],
): unknown {
  if (entry.tools.length === 0) return null
  const runningCount = entry.tools.filter((x) => x.state === 'running').length
  const summary = runningCount > 0
    ? tr(t, 'btw.toolsRunning', 'Running tools ({count})', { count: entry.tools.length })
    : tr(t, 'btw.toolsCalled', 'Called {count} tool(s)', { count: entry.tools.length })
  return h(
    'div',
    { className: 'agy-btw-tools', 'data-btw-tools': '' },
    h(
      'button',
      { type: 'button', className: 'agy-btw-tools-toggle', onClick: onToggle },
      h('span', null, toolsOpen ? '▾' : '▸'),
      h('span', null, summary),
    ),
    !toolsOpen
      ? null
      : h(
          'ul',
          { className: 'agy-btw-tools-list' },
          ...entry.tools.map((tool) =>
            h(
              'li',
              { key: tool.stepKey, className: 'agy-btw-tool-row' },
              h('span', { className: 'agy-btw-tool-state', 'data-state': tool.state }, toolGlyph(tool.state)),
              h('span', null, tool.target ? `${tool.name}(${tool.target})` : tool.name),
            ),
          ),
        ),
  )
}

function renderTurn(
  entry: BtwEntry,
  toolsOpen: boolean,
  onToggleTools: () => void,
  t: BtwCardProps['t'],
): unknown {
  const running = entry.status === 'running'
  return h(
    'div',
    { key: entry.id, className: 'agy-btw-turn', 'data-btw-turn': entry.id },
    h(
      'div',
      { className: 'agy-btw-user-row' },
      h('div', { className: 'agy-btw-user-bubble' }, entry.question),
    ),
    renderToolsStrip(entry, toolsOpen, onToggleTools, t),
    entry.answer.trim() !== ''
      ? renderMarkdown(entry.answer)
      : running
        ? h('div', { className: 'agy-btw-thinking' }, entry.thinking.trim() || tr(t, 'btw.thinking', 'Thinking…'))
        : entry.status === 'aborted'
          ? h('div', { className: 'agy-btw-thinking' }, tr(t, 'btw.aborted', 'Stopped'))
          : null,
    entry.status === 'error'
      ? h('div', { className: 'agy-btw-error', role: 'alert' }, `${tr(t, 'btw.failed', 'Side question failed')}: ${entry.error ?? ''}`)
      : null,
  )
}

function formatBtwStatus(lastEntry: BtwEntry | undefined, t: BtwCardProps['t']): string {
  if (!lastEntry) return ''
  if (lastEntry.status === 'running') {
    return lastEntry.answer.trim() === ''
      ? `${tr(t, 'btw.thinking', 'Thinking…')} · ${tr(t, 'btw.escCancel', 'Esc to cancel')}`
      : `${tr(t, 'btw.streaming', 'Streaming…')} · ${tr(t, 'btw.escCancel', 'Esc to cancel')}`
  }
  const parts: string[] = []
  if (lastEntry.model) parts.push(lastEntry.model)
  const dur = formatDuration(lastEntry.durationMs)
  if (dur) parts.push(dur)
  if (lastEntry.status === 'aborted') parts.push(tr(t, 'btw.aborted', 'Stopped'))
  return parts.join(' · ')
}

export function BtwCard(props: BtwCardProps): unknown {
  const { view, t, onAsk, onCancel, onDismiss, onNavigate } = props
  const [collapsed, setCollapsed] = useState(false)
  const [openTools, setOpenTools] = useState<Record<string, boolean>>({})
  const [copied, setCopied] = useState(false)
  const [draft, setDraft] = useState('')
  const [draftNew, setDraftNew] = useState<{ active: boolean; atRev: number; atEpoch: string | undefined }>({
    active: false,
    atRev: 0,
    atEpoch: undefined,
  })
  const bodyRef = useRef<{ scrollTop?: number; scrollHeight?: number } | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => () => {
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current)
      copyTimerRef.current = null
    }
  }, [])

  const threads = resolveThreads(view)
  const activeIdx = Math.max(0, Math.min(view.activeIndex, Math.max(0, threads.length - 1)))
  const activeThread = threads[activeIdx]
  const isDraftNew = draftNew.active && draftNew.atRev === view.revision && draftNew.atEpoch === view.epoch
  const visibleThread = isDraftNew ? undefined : activeThread
  const entries = visibleThread?.entries ?? []
  const lastEntry = entries[entries.length - 1]
  const isRunning = lastEntry?.status === 'running'

  useEffect(() => {
    const el = bodyRef.current
    if (el && typeof el.scrollHeight === 'number') {
      el.scrollTop = el.scrollHeight
    }
  }, [view.open, isDraftNew, activeIdx, entries.length, lastEntry?.answer.length, lastEntry?.thinking.length])

  if (!view.open) return null

  const badge = tr(t, 'btw.badge', '/atw Side Question')
  const latestWithAnswer = [...entries].reverse().find((e) => e.answer.trim() !== '')

  const statusText = formatBtwStatus(lastEntry, t)

  const copyAnswer = (): void => {
    if (!latestWithAnswer) return
    void win.navigator?.clipboard?.writeText(latestWithAnswer.answer).then(() => {
      setCopied(true)
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null
        setCopied(false)
      }, 1500)
    }).catch(() => undefined)
  }

  const exitDraftNew = (): void => setDraftNew({ active: false, atRev: 0, atEpoch: undefined })

  const submitFollowUp = (): void => {
    const q = draft.trim()
    if (q === '' || isRunning) return
    const wantNew = isDraftNew || !visibleThread
    setDraft('')
    exitDraftNew()
    onAsk(
      q,
      wantNew
        ? { followUp: false, newThread: true }
        : { followUp: true, newThread: false, threadId: visibleThread.id },
    )
  }

  const headerTitle = isDraftNew
    ? tr(t, 'btw.newThreadTitle', 'New side thread')
    : (visibleThread?.title ?? '')

  const spark = h(
    'svg',
    { viewBox: '0 0 24 24', className: 'agy-btw-mark', 'aria-hidden': 'true', focusable: 'false' },
    h('path', { d: BRAND_PATHS.gemini, fill: 'currentColor' }),
  )

  return h(
    'div',
    { className: 'agy-btw-dock', 'data-btw-dock': view.sessionId },
    h(
      'div',
      { className: 'agy-btw-card', 'data-collapsed': collapsed ? 'true' : 'false', role: 'region', 'aria-label': badge },
      h(
        'div',
        { className: 'agy-btw-head' },
        h('span', { className: 'agy-btw-badge' }, spark, h('span', null, badge)),
        h('span', { className: 'agy-btw-question', ...(headerTitle ? { title: headerTitle } : {}) }, headerTitle),
        statusText
          ? h('span', { className: 'agy-btw-status', 'data-running': isRunning ? 'true' : 'false' }, statusText)
          : null,
        h(
          'span',
          { className: 'agy-btw-actions' },
          isDraftNew && threads.length > 0
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'agy-btw-btn',
                  onClick: () => { exitDraftNew(); setCollapsed(false) },
                },
                tr(t, 'btw.backToThreads', 'Back'),
              )
            : null,
          !isDraftNew && threads.length > 1
            ? h(
                'span',
                { className: 'agy-btw-pager' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'agy-btw-btn',
                    disabled: activeIdx <= 0,
                    'aria-label': tr(t, 'btw.prev', 'Previous'),
                    onClick: () => onNavigate(activeIdx - 1),
                  },
                  '‹',
                ),
                h('span', null, `${activeIdx + 1}/${threads.length}`),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'agy-btw-btn',
                    disabled: activeIdx >= threads.length - 1,
                    'aria-label': tr(t, 'btw.next', 'Next'),
                    onClick: () => onNavigate(activeIdx + 1),
                  },
                  '›',
                ),
              )
            : null,
          threads.length > 0 && !isRunning
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'agy-btw-btn',
                  'data-active': isDraftNew ? 'true' : 'false',
                  title: tr(t, 'btw.newThreadActive', 'Start a new side thread'),
                  onClick: () => {
                    if (isDraftNew) exitDraftNew()
                    else setDraftNew({ active: true, atRev: view.revision, atEpoch: view.epoch })
                    if (collapsed) setCollapsed(false)
                  },
                },
                '+ ' + tr(t, 'btw.newThread', 'New'),
              )
            : null,
          latestWithAnswer && !isDraftNew
            ? h(
                'button',
                { type: 'button', className: 'agy-btw-btn', onClick: copyAnswer },
                copied ? tr(t, 'btw.copied', 'Copied') : tr(t, 'btw.copy', 'Copy'),
              )
            : null,
          visibleThread
            ? h(
                'button',
                { type: 'button', className: 'agy-btw-btn', onClick: () => setCollapsed(!collapsed) },
                collapsed ? tr(t, 'btw.expand', 'Expand') : tr(t, 'btw.collapse', 'Collapse'),
              )
            : null,
          isRunning
            ? h(
                'button',
                { type: 'button', className: 'agy-btw-btn agy-btw-btn-danger', onClick: onCancel },
                tr(t, 'btw.stop', 'Stop'),
              )
            : h(
                'button',
                {
                  type: 'button',
                  className: 'agy-btw-btn',
                  title: tr(t, 'btw.dismiss', 'Dismiss (Esc)'),
                  'aria-label': tr(t, 'btw.dismiss', 'Dismiss (Esc)'),
                  onClick: onDismiss,
                },
                '×',
              ),
        ),
      ),
      collapsed
        ? null
        : h(
            'div',
            { className: 'agy-btw-body', ref: bodyRef },
            !visibleThread || entries.length === 0
              ? h('div', { className: 'agy-btw-empty' }, tr(t, 'btw.emptyHint', 'Ask a quick read-only side question without interrupting or altering the main conversation.'))
              : h(
                  'div',
                  { className: 'agy-btw-turns' },
                  ...entries.map((entry) =>
                    renderTurn(
                      entry,
                      Boolean(openTools[entry.id]),
                      () => setOpenTools((prev) => ({ ...prev, [entry.id]: !prev[entry.id] })),
                      t,
                    ),
                  ),
                ),
          ),
      collapsed || isRunning
        ? null
        : h(
            'div',
            { className: 'agy-btw-followup' },
            h('input', {
              type: 'text',
              className: 'agy-btw-input',
              value: draft,
              placeholder: isDraftNew || !visibleThread
                ? tr(t, 'btw.newPlaceholder', 'Ask a new side question…')
                : tr(t, 'btw.followUpPlaceholder', 'Ask a follow-up in this side thread…'),
              onChange: (e: { target?: { value?: string } }) => setDraft(e?.target?.value ?? ''),
              onKeyDown: (e: { key?: string; isComposing?: boolean; preventDefault?: () => void; stopPropagation?: () => void }) => {
                if (e.key === 'Enter' && !e.isComposing) {
                  e.preventDefault?.()
                  e.stopPropagation?.()
                  submitFollowUp()
                } else if (e.key === 'Escape') {
                  e.preventDefault?.()
                  e.stopPropagation?.()
                  onDismiss()
                }
              },
            }),
            h(
              'button',
              {
                type: 'button',
                className: 'agy-btw-send',
                disabled: draft.trim() === '',
                onClick: submitFollowUp,
              },
              tr(t, 'btw.send', 'Send'),
            ),
          ),
    ),
  )
}
