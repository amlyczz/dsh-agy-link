import { observeBodyMutations } from './dom-observer.ts';
import { isInteractionLocked, onScrollSettle } from './scroll-guard.ts';
import { formatTokenCount, calcTokenReduction, formatCompactionSummary } from '../common/compaction.ts';
import { translateOr } from './i18n-bridge.ts';

// Native-parity Compaction Card Presentation for dsh-agy-link.
//
// Matches the visual layout, typography, sticky header, and disclosure transitions
// of DSH's native `@deepseek-ai/dsh-client-ui-chat` CompactionItem, enriched with
// explicit token progression metrics:
//   "上下文已压缩 · xxx k → yyy k tokens (-zz%)"
//
// Supports:
// 1. Modern Markdown anchor markers: `> [✂️ **上下文已压缩**...](#agy-compaction?before=...&after=...&items=...&summary=...)`
// 2. Raw HTML elements: `<div class="agy-compaction-card" data-before=...>`
// 3. Legacy escaped HTML in plain text: `<p>&lt;div class="agy-compaction-card"...&gt;</p>`
//
// Includes TanStack Virtualizer safety: guarded by `isInteractionLocked()` and
// stable idempotency markers (`data-agy-compaction-rendered="true"`).

const COMPACTION_CSS = `
.agy-compaction-row {
  --dsh-compaction-header-height: calc(24px + var(--dsh-content-font-delta, 0px));
  padding: 2px 0;
  margin: 6px 0;
  font-family: inherit;
}

.agy-compaction-button {
  width: 100%;
  height: var(--dsh-compaction-header-height);
  border-radius: var(--dsw-radius-sm, 4px);
  min-width: 0;
  color: var(--dsw-alias-label-tertiary, #888);
  font: inherit;
  font-size: var(--dsh-content-font-size-secondary, 12px);
  text-align: left;
  background: transparent;
  border: none;
  align-items: center;
  padding: 0 4px;
  transition: color 0.1s ease, background 0.1s ease;
  display: flex;
  cursor: pointer;
  box-sizing: border-box;
}

.agy-compaction-button:hover {
  color: var(--dsw-alias-label-secondary, #ccc);
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.08));
}

.agy-compaction-row[data-state="expanded"] .agy-compaction-button {
  position: sticky;
  top: 0;
  z-index: 7;
  background: var(--dsw-alias-bg-base, #1e1e1e);
  border-radius: 0;
}

.agy-compaction-leading {
  width: calc(16px + var(--dsh-content-font-delta, 0px));
  height: calc(16px + var(--dsh-content-font-delta, 0px));
  color: inherit;
  flex: none;
  place-items: center;
  margin-right: 6px;
  display: inline-grid;
}

.agy-compaction-leading svg {
  width: calc(14px + var(--dsh-content-font-delta, 0px));
  height: calc(14px + var(--dsh-content-font-delta, 0px));
}

.agy-compaction-icon-context,
.agy-compaction-icon-chevron {
  grid-area: 1/1;
  justify-content: center;
  align-items: center;
  display: inline-flex;
  transition: opacity 0.12s ease, transform 0.12s ease;
}

.agy-compaction-icon-chevron {
  opacity: 0;
}

.agy-compaction-button:hover .agy-compaction-icon-context {
  opacity: 0;
}

.agy-compaction-button:hover .agy-compaction-icon-chevron {
  opacity: 1;
}

.agy-compaction-row[data-state="expanded"] .agy-compaction-icon-context {
  opacity: 0;
}

.agy-compaction-row[data-state="expanded"] .agy-compaction-icon-chevron {
  opacity: 1;
  transform: rotate(90deg);
}

.agy-compaction-title {
  font-weight: 500;
  color: var(--dsw-alias-label-secondary, #aaa);
}

.agy-compaction-sep {
  margin: 0 6px;
  color: var(--dsw-alias-label-tertiary, #666);
}

.agy-compaction-summary {
  color: var(--dsw-alias-label-tertiary, #888);
  font-size: var(--dsh-content-font-size-secondary, 12px);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.agy-compaction-body {
  padding: 10px 14px;
  margin-top: 4px;
  border-radius: var(--dsw-radius-sm, 6px);
  background: var(--dsw-alias-bg-l1, rgba(127, 127, 127, 0.05));
  border: 1px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.15));
  color: var(--dsw-alias-label-secondary, #ccc);
  font-size: 13px;
  line-height: 1.6;
}

.agy-compaction-metrics-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-bottom: 8px;
  margin-bottom: 8px;
  border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.15));
  font-size: 12px;
}

.agy-metric-item {
  color: var(--dsw-alias-label-secondary, #bbb);
}

.agy-metric-arrow {
  color: var(--dsw-alias-label-tertiary, #666);
  font-weight: 600;
}

.agy-metric-badge {
  background: rgba(16, 185, 129, 0.15);
  color: #10b981;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 11px;
}

.agy-compaction-summary-text {
  white-space: pre-wrap;
  word-break: break-word;
}
`;

function injectStyles(): void {
  if (typeof document === 'undefined') return;
  const styleId = 'dsh-agy-link-compaction-css';
  if (document.getElementById(styleId) === null) {
    const st = document.createElement('style');
    st.id = styleId;
    st.textContent = COMPACTION_CSS;
    const host = document.head ?? document.documentElement;
    if (host) host.appendChild(st);
  }
}

/**
 * Card title, from the plugin's locale binding.
 *
 * `document.documentElement.lang` used to be consulted here as a shortcut, but it
 * is DSH's page language rather than this plugin's locale, and it made the copy
 * disagree with every other surface when the two differed. The binding is the
 * authority; hosts without one get the English default (issue #153).
 */
function getCompactionTitle(): string {
  return translateOr('compaction.contextCompacted', 'Context compacted');
}

export function buildCompactionRow(notice: {
  beforeTokens: number
  afterTokens: number
  items?: number
  summary?: string
}): HTMLElement {
  const { beforeTokens, afterTokens, summary = '' } = notice;
  const summaryLabel = formatCompactionSummary(beforeTokens, afterTokens);
  const reductionLabel = calcTokenReduction(beforeTokens, afterTokens);
  const titleText = getCompactionTitle();

  const row = document.createElement('div');
  row.className = 'agy-compaction-row';
  row.setAttribute('data-state', 'collapsed');

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'agy-compaction-button';
  button.setAttribute('aria-expanded', 'false');

  button.innerHTML = `
    <span class="agy-compaction-leading" aria-hidden="true">
      <svg class="agy-compaction-icon-context" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <rect x="3" y="4" width="18" height="16" rx="2"></rect>
        <line x1="7" y1="8" x2="17" y2="8"></line>
        <line x1="7" y1="12" x2="13" y2="12"></line>
        <line x1="7" y1="16" x2="11" y2="16"></line>
      </svg>
      <svg class="agy-compaction-icon-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <path d="M9 5l7 7-7 7"></path>
      </svg>
    </span>
    <span class="agy-compaction-title">${titleText}</span>
    <span class="agy-compaction-sep" aria-hidden="true">·</span>
    <span class="agy-compaction-summary">${summaryLabel}</span>
  `;

  const body = document.createElement('div');
  body.className = 'agy-compaction-body';
  body.style.display = 'none';

  const metricsBar = document.createElement('div');
  metricsBar.className = 'agy-compaction-metrics-bar';
  metricsBar.innerHTML = `
    <span class="agy-metric-item"><strong>压缩前:</strong> ${formatTokenCount(beforeTokens)} tokens</span>
    <span class="agy-metric-arrow">→</span>
    <span class="agy-metric-item"><strong>压缩后:</strong> ${formatTokenCount(afterTokens)} tokens</span>
    <span class="agy-metric-badge">${reductionLabel}</span>
  `;
  body.appendChild(metricsBar);

  if (summary.trim() !== '') {
    const summaryContent = document.createElement('div');
    summaryContent.className = 'agy-compaction-summary-text';
    summaryContent.textContent = summary;
    body.appendChild(summaryContent);
  }

  button.addEventListener('click', (e) => {
    e.stopPropagation();
    const isExpanded = row.getAttribute('data-state') === 'expanded';
    const nextState = isExpanded ? 'collapsed' : 'expanded';
    row.setAttribute('data-state', nextState);
    button.setAttribute('aria-expanded', String(!isExpanded));
    body.style.display = isExpanded ? 'none' : 'block';
  });

  row.appendChild(button);
  row.appendChild(body);
  return row;
}

/**
 * Scan DOM for compaction markers and transform them into
 * the interactive DeepSeek-like Compaction Card.
 */
export function scanAndEnhanceCompactionCards(root: ParentNode = document): void {
  if (typeof document === 'undefined') return;
  if (isInteractionLocked()) return;

  // 1. Modern markdown links: a[href*="#agy-compaction"]
  const anchors = root.querySelectorAll<HTMLAnchorElement>('a[href*="#agy-compaction"]:not([data-agy-compaction-rendered="true"])');
  for (const anchor of Array.from(anchors)) {
    anchor.setAttribute('data-agy-compaction-rendered', 'true');
    const href = anchor.getAttribute('href') || '';
    const qIdx = href.indexOf('?');
    const queryStr = qIdx >= 0 ? href.slice(qIdx + 1) : '';
    const params = new URLSearchParams(queryStr);
    const beforeTokens = parseInt(params.get('before') || '0', 10);
    const afterTokens = parseInt(params.get('after') || '0', 10);
    const items = parseInt(params.get('items') || '0', 10);
    let summary = '';
    const rawSummary = params.get('summary');
    if (rawSummary) {
      try {
        summary = decodeURIComponent(rawSummary);
      } catch {
        summary = '';
      }
    }

    const container = document.createElement('div');
    container.className = 'agy-compaction-card';
    container.setAttribute('data-agy-compaction-rendered', 'true');
    const row = buildCompactionRow({ beforeTokens, afterTokens, items, summary });
    container.appendChild(row);

    let targetNode: Element = anchor;
    if (targetNode.parentElement && targetNode.parentElement.tagName.toLowerCase() === 'p') {
      targetNode = targetNode.parentElement;
    }
    if (targetNode.parentElement && targetNode.parentElement.tagName.toLowerCase() === 'blockquote') {
      targetNode = targetNode.parentElement;
    }

    if (typeof targetNode.replaceWith === 'function') {
      targetNode.replaceWith(container);
    } else if (targetNode.parentNode) {
      targetNode.parentNode.replaceChild(container, targetNode);
    }
  }

  // 2. Legacy elements: .agy-compaction-card
  const cards = root.querySelectorAll<HTMLElement>('.agy-compaction-card:not([data-agy-compaction-rendered="true"])');
  for (const card of Array.from(cards)) {
    card.setAttribute('data-agy-compaction-rendered', 'true');

    const beforeTokens = parseInt(card.dataset.before || '0', 10);
    const afterTokens = parseInt(card.dataset.after || '0', 10);
    const items = parseInt(card.dataset.items || '0', 10);
    let summary = '';
    if (card.dataset.summary) {
      try {
        summary = decodeURIComponent(card.dataset.summary);
      } catch {
        summary = '';
      }
    }

    const row = buildCompactionRow({ beforeTokens, afterTokens, items, summary });
    card.replaceChildren(row);
  }

  // 3. Legacy escaped <p> containing <div class="agy-compaction-card"...>
  const paragraphs = root.querySelectorAll<HTMLElement>(
    'p:not([data-agy-compaction-scanned="true"]):not([data-agy-compaction-rendered="true"])',
  );
  for (const p of Array.from(paragraphs)) {
    if (typeof p.closest === 'function' && p.closest('.agy-modal-backdrop, .agy-console, .agy-compaction-card') !== null) {
      p.setAttribute('data-agy-compaction-scanned', 'true');
      continue;
    }
    const text = p.textContent || '';
    if (!text.includes('class="agy-compaction-card"') && !text.includes('agy-compaction-card')) {
      p.setAttribute('data-agy-compaction-scanned', 'true');
      continue;
    }
    p.setAttribute('data-agy-compaction-rendered', 'true');

    const beforeMatch = /data-before="(\d+)"/.exec(text);
    const afterMatch = /data-after="(\d+)"/.exec(text);
    const itemsMatch = /data-items="(\d+)"/.exec(text);
    const summaryMatch = /data-summary="([^"]*)"/.exec(text);

    const beforeTokens = beforeMatch ? parseInt(beforeMatch[1] || '0', 10) : 0;
    const afterTokens = afterMatch ? parseInt(afterMatch[1] || '0', 10) : 0;
    const items = itemsMatch ? parseInt(itemsMatch[1] || '0', 10) : 0;
    let summary = '';
    if (summaryMatch && summaryMatch[1]) {
      try {
        summary = decodeURIComponent(summaryMatch[1]);
      } catch {
        summary = '';
      }
    }

    const container = document.createElement('div');
    container.className = 'agy-compaction-card';
    container.setAttribute('data-agy-compaction-rendered', 'true');
    const row = buildCompactionRow({ beforeTokens, afterTokens, items, summary });
    container.appendChild(row);

    let next = p.nextElementSibling;
    while (next) {
      const sib = next;
      const sibTag = sib.tagName ? sib.tagName.toLowerCase() : '';
      const sibText = (sib.textContent || '').trim();
      if (sibTag === 'blockquote' || (sibTag === 'p' && (sibText === '</div>' || sibText === ''))) {
        next = sib.nextElementSibling;
        if (typeof sib.remove === 'function') {
          sib.remove();
        } else if (sib.parentNode) {
          sib.parentNode.removeChild(sib);
        }
      } else {
        break;
      }
    }

    if (typeof p.replaceWith === 'function') {
      p.replaceWith(container);
    } else if (p.parentNode) {
      p.parentNode.replaceChild(container, p);
    }
  }
}

let compactionDispose: (() => void) | null = null;
let compactionScanTimer: ReturnType<typeof setTimeout> | null = null;
let unbindCompactionSettle: (() => void) | null = null;

function scheduleCompactionScan(delayMs = 100): void {
  if (isInteractionLocked()) return;
  if (compactionScanTimer !== null) return;
  compactionScanTimer = setTimeout(() => {
    compactionScanTimer = null;
    if (isInteractionLocked()) return;
    scanAndEnhanceCompactionCards();
  }, delayMs);
}

const COMPACTION_MUTATION_SELECTOR = 'a[href*="#agy-compaction"], .agy-compaction-card';

/** Markers are tiny; never scan huge streaming text nodes on every mutation. */
const MAX_COMPACTION_SCAN_TEXT = 4096;

function hasCompactionMarkerText(text: string): boolean {
  return (
    text.length <= MAX_COMPACTION_SCAN_TEXT &&
    (text.includes('agy-compaction-card') || text.includes('#agy-compaction'))
  );
}

function hasLegacyCompactionParagraph(el: Element): boolean {
  const tag = el.tagName?.toLowerCase();
  if (tag === 'p') {
    if (el.childElementCount > 0) return false;
    const txt = (el.firstChild?.nodeType === 3 ? el.firstChild.nodeValue : el.textContent) ?? '';
    return hasCompactionMarkerText(txt);
  }
  if ((tag === 'div' || tag === 'blockquote') && el.childElementCount > 0 && el.childElementCount <= 3) {
    // Only inspect tiny wrappers with direct leaf <p> children — never flatten
    // large virtualizer/message <div> subtrees via el.textContent during streaming.
    const children = el.children;
    for (let k = 0; k < children.length; k++) {
      const child = children[k];
      if (!child || child.tagName?.toLowerCase() !== 'p' || child.childElementCount > 0) continue;
      const txt = (child.firstChild?.nodeType === 3 ? child.firstChild.nodeValue : child.textContent) ?? '';
      if (hasCompactionMarkerText(txt)) return true;
    }
  }
  return false;
}

export function hasRelevantCompactionMutation(mutations: readonly MutationRecord[]): boolean {
  for (let i = 0; i < mutations.length; i++) {
    const m = mutations[i];
    if (!m) continue;
    if (m.type === 'characterData') {
      const val = m.target?.nodeValue ?? m.target?.textContent ?? '';
      if (hasCompactionMarkerText(val)) return true;
      continue;
    }
    const targetEl = m.target?.nodeType === 1 ? (m.target as Element) : m.target?.parentElement;
    if (targetEl?.closest?.('.agy-modal-backdrop, .agy-console, .agy-compaction-card')) continue;
    for (let j = 0; j < m.addedNodes.length; j++) {
      const added = m.addedNodes[j];
      if (!added) continue;
      if (added.nodeType === 3) {
        const val = added.nodeValue ?? added.textContent ?? '';
        if (hasCompactionMarkerText(val)) return true;
        continue;
      }
      if (added.nodeType !== 1) continue;
      const el = added as Element;
      if (el.closest?.('.agy-modal-backdrop, .agy-console, .agy-compaction-card')) continue;
      if (el.matches?.(COMPACTION_MUTATION_SELECTOR) || el.querySelector?.(COMPACTION_MUTATION_SELECTOR)) {
        return true;
      }
      if (hasLegacyCompactionParagraph(el)) return true;
    }
  }
  return false;
}

export function installCompactionCard(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {};
  compactionDispose?.();
  injectStyles();

  const unbindBody = observeBodyMutations(
    (mutations) => {
      if (hasRelevantCompactionMutation(mutations)) scheduleCompactionScan(100);
    },
    () => scanAndEnhanceCompactionCards(),
  );

  unbindCompactionSettle = onScrollSettle(() => {
    scheduleCompactionScan(240);
  });

  const dispose = () => {
    unbindBody();
    if (compactionScanTimer !== null) {
      clearTimeout(compactionScanTimer);
      compactionScanTimer = null;
    }
    unbindCompactionSettle?.();
    unbindCompactionSettle = null;
    if (compactionDispose === dispose) compactionDispose = null;
  };

  compactionDispose = dispose;
  return dispose;
}
