// Interactive Markdown `[1] [2] [3] [4]` ask-list enhancement for streaming responses.

import {
  BRACKET_OPT_RE,
  CONVERSATION_MARKDOWN_SELECTOR,
  NON_CONVERSATION_ANCESTOR_SELECTOR,
  belongsToMarkdownContainer,
  convertInlineBracketParagraphs,
  directListItems,
  getAskListHeadingLabel,
  isInsideIgnoredContainer,
  parseAskItemFromLi,
  parseBracketLists,
  type MatchedAskList,
  type ParsedAskItem,
} from './decisions-asklist-parse.ts';
import {
  hasComposerDraft,
  insertTextIntoChatComposer,
  isComposerSubmitInFlight,
} from './decisions-composer.ts';
import { translateOr } from './i18n-bridge.ts';

export {
  BRACKET_OPT_RE,
  CONVERSATION_MARKDOWN_SELECTOR,
  NON_CONVERSATION_ANCESTOR_SELECTOR,
  belongsToMarkdownContainer,
};

export const ASKLIST_CSS = `
ul.agy-asklist, ol.agy-asklist { list-style: none !important; padding-left: 0 !important; margin: 8px 0 10px 0 !important; display: flex; flex-direction: column; gap: 4px; }
li.agy-asklist-item { list-style: none !important; cursor: pointer; padding: 7px 12px !important; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.2)); background: var(--dsw-alias-bg-layer-1, rgba(127, 127, 127, 0.04)); transition: background 0.12s ease, border-color 0.12s ease; }
li.agy-asklist-item:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.1)); border-color: var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.34)); }
li.agy-asklist-item.agy-asklist-selected { background: rgba(37, 99, 235, 0.08) !important; border-color: var(--dsw-alias-state-business-primary, #2563eb) !important; color: var(--dsw-alias-label-primary, inherit); }
.agy-asklist-bar { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin: 6px 0 6px 0; padding: 6px 10px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.18)); background: var(--dsw-alias-bg-layer-1, rgba(127, 127, 127, 0.04)); }
.agy-asklist-status { font-size: 12px; color: var(--dsw-alias-label-secondary, #64748b); margin-right: auto; }
.agy-asklist-btn { padding: 4px 10px; border-radius: 6px; font-size: 12px; font-weight: 500; cursor: pointer; border: 1px solid var(--dsw-alias-state-business-primary, #2563eb); background: var(--dsw-alias-state-business-primary, #2563eb); color: #ffffff; transition: opacity 0.12s ease, background 0.12s ease, border-color 0.12s ease; }
.agy-asklist-btn:disabled { opacity: 0.4; cursor: not-allowed; }
.agy-asklist-btn:not(:disabled):hover { opacity: 0.9; }
.agy-asklist-btn--ghost { background: transparent; border-color: var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.25)); color: var(--dsw-alias-label-primary, #334155); }
.agy-asklist-btn--ghost:not(:disabled):hover { opacity: 1; background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.1)); }
`;

interface ContainerBarRecord {
  bar: HTMLDivElement;
  submitInFlight: boolean;
}

interface TrackedAskSnapshot {
  lists: HTMLElement[];
  liNodes: Set<HTMLElement>;
  liTexts: WeakMap<HTMLElement, string>;
}

const askListSelectionStore = new WeakMap<HTMLElement, Map<HTMLElement, Set<string>>>();
const askListMetaStore = new WeakMap<HTMLElement, MatchedAskList[]>();
const askListBarStore = new WeakMap<HTMLElement, ContainerBarRecord>();
const askListSnapshotStore = new WeakMap<HTMLElement, TrackedAskSnapshot>();
const askListItemUnbindStore = new WeakMap<HTMLElement, () => void>();
const activeFeedbackTimers = new Set<ReturnType<typeof setTimeout>>();

/** Cancel all pending ask-list feedback timers (for plugin dispose / test teardown). */
export function clearAskListTimers(): void {
  for (const timer of activeFeedbackTimers) {
    clearTimeout(timer);
  }
  activeFeedbackTimers.clear();
}

function scheduleFeedback(btn: HTMLButtonElement, label: string, restore: () => string, delayMs: number): void {
  if (!btn.isConnected) return;
  btn.textContent = label;
  const timer = setTimeout(() => {
    activeFeedbackTimers.delete(timer);
    if (btn.isConnected) btn.textContent = restore();
  }, delayMs);
  activeFeedbackTimers.add(timer);
}

const COPY = {
  statusMultiSelected: (count: number) =>
    translateOr('asklist.statusMultiSelected', 'Multi-select · {count} selected — click Submit when ready', { count }),
  statusMultiIdle: () =>
    translateOr('asklist.statusMultiIdle', 'Multi-select · click options above to toggle'),
  statusAnswered: (answered: number, total: number) =>
    translateOr('asklist.statusAnswered', '{answered}/{total} answered — click Submit when ready', { answered, total }),
  statusIdle: (total: number) =>
    translateOr('asklist.statusIdle', '{total} question(s) — click [1][2][3] options above', { total }),
  modeMulti: () => translateOr('asklist.modeMulti', '☑ Multi'),
  modeSingle: () => translateOr('asklist.modeSingle', '◉ Single'),
  modeMultiTitle: () => translateOr('asklist.modeMultiTitle', 'Multi-select active — click to switch to single-select'),
  modeSingleTitle: () => translateOr('asklist.modeSingleTitle', 'Single-select active — click to switch to multi-select'),
  submit: () => translateOr('asklist.submit', '✓ Submit answer'),
  submitted: () => translateOr('asklist.submitted', '✓ Submitted'),
  fill: () => translateOr('asklist.fill', '💬 Insert into chat'),
  filled: () => translateOr('asklist.filled', '✓ Inserted'),
  questionPrefix: (index: number, value: string) =>
    translateOr('asklist.questionPrefix', 'Q{index}: {value}', { index, value }),
};

/**
 * True when an already-scanned ask-list container had a DOM node replaced
 * (even at identical text length) or an item's streamed text changed.
 */
export function needsAskListRefresh(container: HTMLElement): boolean {
  const snap = askListSnapshotStore.get(container);
  if (!snap) return false;
  for (const list of snap.lists) {
    if (!list.isConnected) return true;
    for (const li of directListItems(list)) {
      if (parseAskItemFromLi(li) === null) {
        // Ordinary non-option items in a mixed list are intentionally not enhanced;
        // only trigger refresh if an item was previously tracked/enhanced and turned ordinary.
        if (snap.liNodes.has(li) || li.dataset.agyAskItemEnhanced === 'true') return true;
        continue;
      }
      if (!snap.liNodes.has(li) || li.dataset.agyAskItemEnhanced !== 'true') return true;
      if (snap.liTexts.get(li) !== (li.textContent ?? '')) return true;
    }
  }
  for (const li of snap.liNodes) {
    if (!li.isConnected) return true;
  }
  return false;
}

function createActionBar(container: HTMLElement): HTMLDivElement {
  const bar = document.createElement('div');
  bar.className = 'agy-asklist-bar';

  const status = document.createElement('span');
  status.className = 'agy-asklist-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');

  const modeBtn = document.createElement('button');
  modeBtn.type = 'button';
  modeBtn.className = 'agy-asklist-btn agy-asklist-btn--ghost';
  modeBtn.setAttribute('data-agy-asklist-mode', '1');
  modeBtn.setAttribute('aria-pressed', 'false');
  modeBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    toggleAskListContainerMode(container);
  });

  const submitBtn = document.createElement('button');
  submitBtn.type = 'button';
  submitBtn.className = 'agy-asklist-btn';
  submitBtn.setAttribute('data-agy-asklist-submit', '1');
  submitBtn.textContent = COPY.submit();
  submitBtn.disabled = true;

  const fillBtn = document.createElement('button');
  fillBtn.type = 'button';
  fillBtn.className = 'agy-asklist-btn agy-asklist-btn--ghost';
  fillBtn.setAttribute('data-agy-asklist-fill', '1');
  fillBtn.textContent = COPY.fill();
  fillBtn.disabled = true;

  submitBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (askListBarStore.get(container)?.submitInFlight) return;
    submitAskListSelection(container, submitBtn, fillBtn);
  });

  fillBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const payload = buildAskListPayload(container);
    if (!payload) return;
    if (insertTextIntoChatComposer(payload, { replace: false, autoSubmit: false })) {
      scheduleFeedback(fillBtn, COPY.filled(), COPY.fill, 1500);
    }
  });

  bar.appendChild(status);
  bar.appendChild(modeBtn);
  bar.appendChild(submitBtn);
  bar.appendChild(fillBtn);
  return bar;
}

function toggleAskListContainerMode(container: HTMLElement): void {
  const curLists = askListMetaStore.get(container) ?? [];
  const state = askListSelectionStore.get(container);
  if (!state) return;
  const nextMulti = !curLists.some(({ list }) => list.dataset.agyAsklistMulti === '1');
  for (const { list } of curLists) {
    list.dataset.agyAsklistMulti = nextMulti ? '1' : '0';
    list.setAttribute('role', nextMulti ? 'group' : 'radiogroup');
    const liveItems = directListItems(list).map(parseAskItemFromLi).filter((x): x is ParsedAskItem => x !== null);
    for (const item of liveItems) item.li.setAttribute('role', nextMulti ? 'checkbox' : 'radio');
    if (!nextMulti) {
      const cur = state.get(list);
      if (cur && cur.size > 1) {
        const keptNum = cur.values().next().value;
        const nextSet = keptNum !== undefined ? new Set<string>([keptNum]) : new Set<string>();
        for (const item of liveItems) {
          const isKept = keptNum !== undefined && item.num === keptNum;
          item.li.classList.toggle('agy-asklist-selected', isKept);
          item.li.setAttribute('aria-checked', isKept ? 'true' : 'false');
        }
        if (nextSet.size > 0) state.set(list, nextSet);
        else state.delete(list);
      }
    }
  }
  syncAskListBar(container);
}

/** Update action-bar text/attributes only when changed to avoid self-induced MutationObserver loops. */
function syncAskListBar(container: HTMLElement): void {
  const rec = askListBarStore.get(container);
  const state = askListSelectionStore.get(container);
  if (!rec || !state) return;
  const bar = rec.bar;
  const curLists = askListMetaStore.get(container) ?? [];
  const total = curLists.length;
  let answeredCount = 0;
  let totalSelectedItems = 0;
  for (const { list } of curLists) {
    const selectedNums = state.get(list);
    if (selectedNums && selectedNums.size > 0) {
      answeredCount++;
      totalSelectedItems += selectedNums.size;
    }
  }
  const anyMulti = curLists.some(({ list }) => list.dataset.agyAsklistMulti === '1');
  const statusEl = bar.querySelector('.agy-asklist-status');
  if (statusEl) {
    const nextStatus =
      total === 1 && anyMulti
        ? (totalSelectedItems > 0 ? COPY.statusMultiSelected(totalSelectedItems) : COPY.statusMultiIdle())
        : (answeredCount > 0 ? COPY.statusAnswered(answeredCount, total) : COPY.statusIdle(total));
    if (statusEl.textContent !== nextStatus) statusEl.textContent = nextStatus;
  }
  const modeBtn = bar.querySelector<HTMLButtonElement>('[data-agy-asklist-mode]');
  if (modeBtn) {
    const nextText = anyMulti ? COPY.modeMulti() : COPY.modeSingle();
    const nextTitle = anyMulti ? COPY.modeMultiTitle() : COPY.modeSingleTitle();
    const nextPressed = anyMulti ? 'true' : 'false';
    if (modeBtn.textContent !== nextText) modeBtn.textContent = nextText;
    if (modeBtn.title !== nextTitle) modeBtn.title = nextTitle;
    if (modeBtn.getAttribute('aria-pressed') !== nextPressed) modeBtn.setAttribute('aria-pressed', nextPressed);
  }
  const nextDisabled = answeredCount === 0 || rec.submitInFlight;
  const submitBtn = bar.querySelector<HTMLButtonElement>('[data-agy-asklist-submit]');
  const fillBtn = bar.querySelector<HTMLButtonElement>('[data-agy-asklist-fill]');
  if (submitBtn && submitBtn.disabled !== nextDisabled) submitBtn.disabled = nextDisabled;
  if (fillBtn && fillBtn.disabled !== nextDisabled) fillBtn.disabled = nextDisabled;
}

/** Always read live DOM text so streamed growth or replaced `<li>` nodes never emit stale payloads. */
function buildAskListPayload(container: HTMLElement): string {
  const curLists = askListMetaStore.get(container) ?? [];
  const state = askListSelectionStore.get(container);
  if (!state) return '';
  const lines: string[] = [];
  curLists.forEach(({ list }, idx) => {
    const selectedNums = state.get(list);
    if (!selectedNums || selectedNums.size === 0) return;
    const liveByNum = new Map<string, string>();
    for (const li of directListItems(list)) {
      const parsed = parseAskItemFromLi(li);
      if (parsed) liveByNum.set(parsed.num, parsed.text);
    }
    const chosenParts: string[] = [];
    for (const num of selectedNums) {
      const liveText = liveByNum.get(num);
      if (liveText !== undefined) chosenParts.push(`[${num}] ${liveText}`);
    }
    if (chosenParts.length === 0) return;
    const formatted = chosenParts.join('; ');
    lines.push(curLists.length > 1 ? COPY.questionPrefix(idx + 1, formatted) : formatted);
  });
  return lines.join('\n');
}

function submitAskListSelection(
  container: HTMLElement,
  submitBtn: HTMLButtonElement | null,
  fillBtn: HTMLButtonElement | null,
): void {
  const rec = askListBarStore.get(container);
  if (!rec || rec.submitInFlight || isComposerSubmitInFlight()) return;
  const payload = buildAskListPayload(container);
  if (!payload) return;

  // Never silently destroy an in-progress user draft in the composer.
  if (hasComposerDraft()) {
    if (insertTextIntoChatComposer(payload, { replace: false, autoSubmit: false }) && fillBtn) {
      scheduleFeedback(fillBtn, COPY.filled(), COPY.fill, 1500);
    }
    return;
  }

  rec.submitInFlight = true;
  syncAskListBar(container);
  const scheduled = insertTextIntoChatComposer(payload, {
    replace: true,
    autoSubmit: true,
    onSubmitResult: (sent) => {
      rec.submitInFlight = false;
      syncAskListBar(container);
      if (sent && submitBtn) {
        scheduleFeedback(submitBtn, COPY.submitted(), COPY.submit, 1800);
      }
    },
  });
  if (!scheduled) {
    rec.submitInFlight = false;
    syncAskListBar(container);
  }
}

function bindAskListItem(container: HTMLElement, list: HTMLElement, liNode: HTMLElement): void {
  if (liNode.dataset.agyAskItemBound === 'true') return;
  liNode.dataset.agyAskItemBound = 'true';

  const selectThis = (e: Event) => {
    if (list.dataset.agyAsklistEnhanced !== 'true' || liNode.dataset.agyAskItemEnhanced !== 'true') return;
    const targetEl = e.target instanceof Element ? e.target : null;
    if (e.type === 'click' && targetEl?.closest?.('a[href]')) return;
    e.preventDefault();
    e.stopPropagation();
    const curState = askListSelectionStore.get(container);
    if (!curState) return;
    const live = parseAskItemFromLi(liNode);
    if (!live) return;
    if (list.dataset.agyAsklistMulti === '1') {
      const current = new Set(curState.get(list) ?? []);
      if (current.has(live.num)) {
        current.delete(live.num);
        liNode.classList?.remove('agy-asklist-selected');
        liNode.setAttribute?.('aria-checked', 'false');
      } else {
        current.add(live.num);
        liNode.classList?.add('agy-asklist-selected');
        liNode.setAttribute?.('aria-checked', 'true');
      }
      if (current.size > 0) curState.set(list, current);
      else curState.delete(list);
    } else {
      for (const siblingLi of directListItems(list)) {
        siblingLi.classList?.remove('agy-asklist-selected');
        siblingLi.setAttribute?.('aria-checked', 'false');
      }
      liNode.classList?.add('agy-asklist-selected');
      liNode.setAttribute?.('aria-checked', 'true');
      curState.set(list, new Set([live.num]));
    }
    syncAskListBar(container);
  };

  const onDblClick = (e: Event) => {
    if (list.dataset.agyAsklistEnhanced !== 'true' || liNode.dataset.agyAskItemEnhanced !== 'true') return;
    if (list.dataset.agyAsklistMulti === '1') return;
    const targetEl = e.target instanceof Element ? e.target : null;
    if (targetEl?.closest?.('a[href]')) return;
    selectThis(e);
    if ((askListMetaStore.get(container) ?? []).length === 1) {
      const curRec = askListBarStore.get(container);
      const sBtn = curRec?.bar.querySelector<HTMLButtonElement>('[data-agy-asklist-submit]') ?? null;
      const fBtn = curRec?.bar.querySelector<HTMLButtonElement>('[data-agy-asklist-fill]') ?? null;
      submitAskListSelection(container, sBtn, fBtn);
    }
  };

  const onKeyDown = (e: Event) => {
    if (list.dataset.agyAsklistEnhanced !== 'true' || liNode.dataset.agyAskItemEnhanced !== 'true') return;
    const key = (e as KeyboardEvent).key;
    if (key === 'Enter' || key === ' ') selectThis(e);
  };

  liNode.addEventListener?.('click', selectThis);
  liNode.addEventListener?.('dblclick', onDblClick);
  liNode.addEventListener?.('keydown', onKeyDown);
  askListItemUnbindStore.set(liNode, () => {
    liNode.removeEventListener?.('click', selectThis);
    liNode.removeEventListener?.('dblclick', onDblClick);
    liNode.removeEventListener?.('keydown', onKeyDown);
  });
}

function cleanupEnhancedItem(li: HTMLElement): void {
  askListItemUnbindStore.get(li)?.();
  askListItemUnbindStore.delete(li);
  delete li.dataset.agyAskItemEnhanced;
  delete li.dataset.agyAskItemBound;
  li.classList?.remove('agy-asklist-item', 'agy-asklist-selected');
  li.removeAttribute?.('role');
  li.removeAttribute?.('aria-checked');
  li.removeAttribute?.('tabindex');
}

function cleanupEnhancedList(list: HTMLElement): void {
  delete list.dataset.agyAsklistEnhanced;
  delete list.dataset.agyAsklistMulti;
  list.classList?.remove('agy-asklist');
  list.removeAttribute?.('role');
  list.removeAttribute?.('aria-label');
  for (const li of directListItems(list)) {
    cleanupEnhancedItem(li);
  }
}

function teardownAskListContainer(container: HTMLElement): boolean {
  const rec = askListBarStore.get(container);
  const prevSnap = askListSnapshotStore.get(container);
  const prevMeta = askListMetaStore.get(container);
  const prevState = askListSelectionStore.get(container);
  if (!rec && !prevSnap && !prevMeta && !prevState) return false;

  if (rec) {
    rec.submitInFlight = false;
    rec.bar.remove?.();
    askListBarStore.delete(container);
  }
  const staleLists = new Set<HTMLElement>();
  for (const l of prevSnap?.lists ?? []) staleLists.add(l);
  for (const m of prevMeta ?? []) staleLists.add(m.list);
  for (const l of prevState?.keys() ?? []) staleLists.add(l);
  for (const l of staleLists) cleanupEnhancedList(l);

  askListMetaStore.delete(container);
  askListSelectionStore.delete(container);
  askListSnapshotStore.delete(container);
  return true;
}

/**
 * Incrementally enhance `[1][2][3]` Markdown choice lists owned by `container`.
 * Reads live DOM text at selection/submission time so streaming item growth and
 * React node replacements never submit truncated or stale payloads, and tears
 * down stale bars/state cleanly if a list collapses below 2 options or disappears.
 */
export function enhanceBracketedAskLists(container: HTMLElement): boolean {
  if (!container || typeof container.querySelectorAll !== 'function') return false;
  if (typeof document === 'undefined' || (document as { nodeType?: number }).nodeType !== 9) return false;
  if (isInsideIgnoredContainer(container, NON_CONVERSATION_ANCESTOR_SELECTOR)) return false;

  convertInlineBracketParagraphs(container);
  const matchedLists = parseBracketLists(container);
  if (matchedLists.length === 0) return teardownAskListContainer(container);

  let state = askListSelectionStore.get(container);
  if (!state) {
    state = new Map();
    askListSelectionStore.set(container, state);
  }
  const prevSnap = askListSnapshotStore.get(container);
  askListMetaStore.set(container, matchedLists);

  let mutated = false;
  const activeListSet = new Set(matchedLists.map((m) => m.list));
  for (const prevList of new Set([...state.keys(), ...(prevSnap?.lists ?? [])])) {
    if (!activeListSet.has(prevList)) {
      cleanupEnhancedList(prevList);
      state.delete(prevList);
      mutated = true;
    }
  }

  const snapshot: TrackedAskSnapshot = { lists: [], liNodes: new Set(), liTexts: new WeakMap() };
  for (const { list, parsed, isMulti } of matchedLists) {
    snapshot.lists.push(list);
    if (list.dataset.agyAsklistEnhanced !== 'true') {
      list.dataset.agyAsklistEnhanced = 'true';
      list.dataset.agyAsklistMulti = isMulti ? '1' : '0';
      list.classList?.add('agy-asklist');
      list.setAttribute?.('role', isMulti ? 'group' : 'radiogroup');
      list.setAttribute?.('aria-label', getAskListHeadingLabel(list));
      mutated = true;
    }
    const multiNow = list.dataset.agyAsklistMulti === '1';
    const validNums = new Set(parsed.map((p) => p.num));
    const parsedLis = new Set(parsed.map((p) => p.li));
    // Clean any item that degraded into ordinary text while >= 2 options remain.
    for (const li of directListItems(list)) {
      if (!parsedLis.has(li) && (li.dataset.agyAskItemEnhanced === 'true' || li.dataset.agyAskItemBound === 'true')) {
        cleanupEnhancedItem(li);
        mutated = true;
      }
    }
    // Reconcile selection state so removed option numbers never leave Submit enabled with an empty payload.
    const selectedNums = state.get(list);
    if (selectedNums) {
      for (const num of Array.from(selectedNums)) {
        if (!validNums.has(num)) selectedNums.delete(num);
      }
      if (selectedNums.size === 0) state.delete(list);
    }
    for (const entry of parsed) {
      snapshot.liNodes.add(entry.li);
      snapshot.liTexts.set(entry.li, entry.li.textContent ?? '');
      const isSelected = Boolean(selectedNums?.has(entry.num));
      const checkedVal = isSelected ? 'true' : 'false';
      if (entry.li.dataset.agyAskItemEnhanced === 'true') {
        if (entry.li.classList?.contains('agy-asklist-selected') !== isSelected) {
          entry.li.classList?.toggle('agy-asklist-selected', isSelected);
        }
        if (entry.li.getAttribute?.('aria-checked') !== checkedVal) {
          entry.li.setAttribute?.('aria-checked', checkedVal);
        }
        continue;
      }
      mutated = true;
      entry.li.dataset.agyAskItemEnhanced = 'true';
      entry.li.classList?.add('agy-asklist-item');
      entry.li.classList?.toggle('agy-asklist-selected', isSelected);
      entry.li.setAttribute?.('role', multiNow ? 'checkbox' : 'radio');
      entry.li.setAttribute?.('aria-checked', checkedVal);
      entry.li.setAttribute?.('tabindex', '0');
      bindAskListItem(container, list, entry.li);
    }
  }

  askListSnapshotStore.set(container, snapshot);

  const lastList = matchedLists[matchedLists.length - 1]!.list;
  let rec = askListBarStore.get(container);
  if (!rec) {
    rec = { bar: createActionBar(container), submitInFlight: false };
    askListBarStore.set(container, rec);
    mutated = true;
  }
  if (lastList.nextElementSibling !== rec.bar) {
    lastList.parentNode?.insertBefore(rec.bar, lastList.nextSibling);
    mutated = true;
  }
  syncAskListBar(container);
  return mutated;
}
