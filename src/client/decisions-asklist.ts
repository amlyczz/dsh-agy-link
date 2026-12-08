// Interactive Markdown `[1] [2] [3] [4]` ask-list enhancement for streaming responses.

import { insertTextIntoChatComposer } from './decisions-composer.ts';
import { translateOr } from './i18n-bridge.ts';

export const ASKLIST_CSS = `
ul.agy-asklist,
ol.agy-asklist {
  list-style: none !important;
  padding-left: 0 !important;
  margin: 8px 0 10px 0 !important;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

li.agy-asklist-item {
  list-style: none !important;
  cursor: pointer !important;
  padding: 8px 12px !important;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.28));
  background: var(--dsw-alias-bg-l1, rgba(127, 127, 127, 0.06));
  transition: background 0.15s ease, border-color 0.15s ease, transform 0.1s ease;
  user-select: none;
}

li.agy-asklist-item:hover {
  background: var(--dsw-alias-bg-hover, rgba(127, 127, 127, 0.16));
  border-color: var(--dsw-alias-border-l4, rgba(127, 127, 127, 0.5));
}

li.agy-asklist-item.agy-asklist-selected {
  background: rgba(16, 185, 129, 0.16) !important;
  border-color: #10b981 !important;
  color: var(--dsw-alias-label-primary, inherit);
  box-shadow: inset 3px 0 0 #10b981;
}

.agy-asklist-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin: 8px 0 6px 0;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.22));
  background: var(--dsw-alias-bg-l2, rgba(127, 127, 127, 0.07));
}

.agy-asklist-status {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, #888);
  margin-right: auto;
}

.agy-asklist-btn {
  padding: 5px 12px;
  border-radius: 6px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  border: 1px solid #10b981;
  background: rgba(16, 185, 129, 0.16);
  color: #10b981;
  transition: all 0.15s ease;
}

.agy-asklist-btn:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}

.agy-asklist-btn:not(:disabled):hover {
  background: #10b981;
  color: #ffffff;
}

.agy-asklist-btn--ghost {
  background: transparent;
}
`;

export const BRACKET_OPT_RE = /^\s*(?:[-*•+]\s*)?(?:\[(\d+)\]|【(\d+)】)\s*([\s\S]+)$/;
const MULTI_SELECT_HINT_RE = /(?:多选|可复选|复选|全选|哪几项|哪几个|哪些|select\s+all|multiple|choose\s+all)/i;

interface ParsedAskItem {
  li: HTMLElement;
  num: string;
  text: string;
  raw: string;
}

interface MatchedAskList {
  list: HTMLElement;
  parsed: ParsedAskItem[];
  isMulti: boolean;
}

const askListSelectionStore = new WeakMap<HTMLElement, Map<HTMLElement, ParsedAskItem[]>>();
const askListMetaStore = new WeakMap<HTMLElement, MatchedAskList[]>();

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

function isInsideIgnoredContainer(el: HTMLElement, selector: string): boolean {
  return typeof el.closest === 'function' && el.closest(selector) !== null;
}

function directListItems(list: HTMLElement): HTMLElement[] {
  const children = Array.from(list.children ?? []);
  return children.filter((el): el is HTMLElement => el.tagName === 'LI');
}

function convertInlineBracketParagraphs(container: HTMLElement): void {
  if (typeof document === 'undefined' || typeof container.querySelectorAll !== 'function') return;
  const paras = Array.from(container.querySelectorAll<HTMLElement>('p'));
  for (const p of paras) {
    if (p.dataset?.agyAskParaConverted === 'true') continue;
    if (isInsideIgnoredContainer(p, 'pre, code, .agy-asklist, .agy-asklist-bar')) continue;
    if (typeof p.replaceWith !== 'function') continue;
    const rawText = p.innerText ?? p.textContent ?? '';
    if (!/\[1\]|【1】/.test(rawText)) continue;
    const lines = rawText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const optIndices: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (BRACKET_OPT_RE.test(lines[i] ?? '')) optIndices.push(i);
    }
    if (optIndices.length < 2) continue;
    p.dataset.agyAskParaConverted = 'true';
    const frag = document.createDocumentFragment();
    const firstOpt = optIndices[0]!;
    if (firstOpt > 0) {
      const lead = document.createElement('p');
      lead.textContent = lines.slice(0, firstOpt).join('\n');
      frag.appendChild(lead);
    }
    const ul = document.createElement('ul');
    for (let i = firstOpt; i < lines.length; i++) {
      const m = BRACKET_OPT_RE.exec(lines[i] ?? '');
      if (m) {
        const li = document.createElement('li');
        li.textContent = `[${m[1] || m[2]}] ${(m[3] ?? '').trim()}`;
        ul.appendChild(li);
      } else {
        const tail = document.createElement('p');
        tail.textContent = lines[i] ?? '';
        frag.appendChild(ul);
        frag.appendChild(tail);
        break;
      }
    }
    if (ul.children.length >= 2 && !ul.parentNode) frag.appendChild(ul);
    p.replaceWith(frag);
  }
}

function isAskListMultiSelect(list: HTMLElement): boolean {
  let prev = list.previousElementSibling;
  let nonEmpty = 0;
  let steps = 0;
  while (prev && steps < 8 && nonEmpty < 4) {
    const txt = (prev.textContent ?? '').trim();
    if (txt) {
      nonEmpty++;
      if (MULTI_SELECT_HINT_RE.test(txt)) return true;
    }
    prev = prev.previousElementSibling;
    steps++;
  }
  return false;
}

function parseBracketLists(container: HTMLElement): MatchedAskList[] {
  const lists = Array.from(container.querySelectorAll<HTMLElement>('ul, ol'));
  const matched: MatchedAskList[] = [];
  for (const list of lists) {
    if (isInsideIgnoredContainer(list, 'nav, aside, [role="menu"], [role="listbox"], pre, code')) continue;
    const parsed: ParsedAskItem[] = [];
    for (const li of directListItems(list)) {
      const raw = (li.textContent ?? '').trim();
      const m = BRACKET_OPT_RE.exec(raw);
      if (!m) continue;
      parsed.push({ li, num: m[1] || m[2] || '', text: (m[3] ?? '').trim(), raw });
    }
    if (parsed.length >= 2) {
      matched.push({ list, parsed, isMulti: isAskListMultiSelect(list) });
    }
  }
  return matched;
}

function createActionBar(
  getMatched: () => MatchedAskList[],
  state: Map<HTMLElement, ParsedAskItem[]>,
  buildPayload: () => string,
  syncBar: () => void,
): HTMLDivElement {
  const bar = document.createElement('div');
  bar.className = 'agy-asklist-bar';

  const status = document.createElement('span');
  status.className = 'agy-asklist-status';

  const modeBtn = document.createElement('button');
  modeBtn.type = 'button';
  modeBtn.className = 'agy-asklist-btn agy-asklist-btn--ghost';
  modeBtn.setAttribute('data-agy-asklist-mode', '1');
  modeBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const curLists = getMatched();
    const nextMulti = !curLists.some(({ list }) => list.dataset.agyAsklistMulti === '1');
    for (const { list, parsed } of curLists) {
      list.dataset.agyAsklistMulti = nextMulti ? '1' : '0';
      for (const item of parsed) item.li.setAttribute('role', nextMulti ? 'checkbox' : 'radio');
      if (!nextMulti) {
        const cur = state.get(list);
        if (Array.isArray(cur) && cur.length > 1) {
          const kept = cur[0]!;
          for (const item of parsed) {
            const isKept = item.num === kept.num;
            item.li.classList.toggle('agy-asklist-selected', isKept);
            item.li.setAttribute('aria-checked', isKept ? 'true' : 'false');
          }
          state.set(list, [kept]);
        }
      }
    }
    syncBar();
  });

  const submitBtn = document.createElement('button');
  submitBtn.type = 'button';
  submitBtn.className = 'agy-asklist-btn';
  submitBtn.setAttribute('data-agy-asklist-submit', '1');
  submitBtn.textContent = COPY.submit();
  submitBtn.disabled = true;
  submitBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const payload = buildPayload();
    if (!payload) return;
    if (insertTextIntoChatComposer(payload, { replace: true, autoSubmit: true })) {
      submitBtn.textContent = COPY.submitted();
      setTimeout(() => { submitBtn.textContent = COPY.submit(); }, 1800);
    }
  });

  const fillBtn = document.createElement('button');
  fillBtn.type = 'button';
  fillBtn.className = 'agy-asklist-btn agy-asklist-btn--ghost';
  fillBtn.setAttribute('data-agy-asklist-fill', '1');
  fillBtn.textContent = COPY.fill();
  fillBtn.disabled = true;
  fillBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const payload = buildPayload();
    if (!payload) return;
    if (insertTextIntoChatComposer(payload, { replace: false, autoSubmit: false })) {
      fillBtn.textContent = COPY.filled();
      setTimeout(() => { fillBtn.textContent = COPY.fill(); }, 1500);
    }
  });

  bar.appendChild(status);
  bar.appendChild(modeBtn);
  bar.appendChild(submitBtn);
  bar.appendChild(fillBtn);
  return bar;
}

/**
 * Incrementally enhance `[1][2][3]` Markdown choice lists inside `container`.
 * Uses item-level `data-agy-ask-item-enhanced` so late-streaming items `[3][4]`
 * bind cleanly and participate in mutual exclusion with earlier items `[1][2]`.
 */
export function enhanceBracketedAskLists(container: HTMLElement): boolean {
  if (!container || typeof container.querySelectorAll !== 'function') return false;
  if (typeof document === 'undefined' || (document as { nodeType?: number }).nodeType !== 9) return false;
  convertInlineBracketParagraphs(container);
  const matchedLists = parseBracketLists(container);
  if (matchedLists.length === 0) return false;

  let state = askListSelectionStore.get(container);
  if (!state) {
    state = new Map();
    askListSelectionStore.set(container, state);
  }
  askListMetaStore.set(container, matchedLists);
  const getMatched = () => askListMetaStore.get(container) ?? matchedLists;

  const syncBar = () => {
    const bar = container.querySelector('.agy-asklist-bar');
    if (!bar) return;
    const curLists = getMatched();
    const total = curLists.length;
    let answeredCount = 0;
    let totalSelectedItems = 0;
    for (const { list } of curLists) {
      const arr = state.get(list);
      if (Array.isArray(arr) && arr.length > 0) {
        answeredCount++;
        totalSelectedItems += arr.length;
      }
    }
    const statusEl = bar.querySelector('.agy-asklist-status');
    if (statusEl) {
      const isMultiNow = curLists.some(({ list }) => list.dataset.agyAsklistMulti === '1');
      if (total === 1 && isMultiNow) {
        statusEl.textContent = totalSelectedItems > 0 ? COPY.statusMultiSelected(totalSelectedItems) : COPY.statusMultiIdle();
      } else {
        statusEl.textContent = answeredCount > 0 ? COPY.statusAnswered(answeredCount, total) : COPY.statusIdle(total);
      }
    }
    const modeBtn = bar.querySelector<HTMLButtonElement>('[data-agy-asklist-mode]');
    if (modeBtn) {
      const anyMulti = curLists.some(({ list }) => list.dataset.agyAsklistMulti === '1');
      modeBtn.textContent = anyMulti ? COPY.modeMulti() : COPY.modeSingle();
      modeBtn.title = anyMulti ? COPY.modeMultiTitle() : COPY.modeSingleTitle();
    }
    const submitBtn = bar.querySelector<HTMLButtonElement>('[data-agy-asklist-submit]');
    const fillBtn = bar.querySelector<HTMLButtonElement>('[data-agy-asklist-fill]');
    if (submitBtn) submitBtn.disabled = answeredCount === 0;
    if (fillBtn) fillBtn.disabled = answeredCount === 0;
  };

  const buildPayload = () => {
    const curLists = getMatched();
    const lines: string[] = [];
    curLists.forEach(({ list }, idx) => {
      const chosen = state.get(list);
      if (!Array.isArray(chosen) || chosen.length === 0) return;
      const formatted = chosen.map((c) => `[${c.num}] ${c.text}`).join('; ');
      lines.push(curLists.length > 1 ? COPY.questionPrefix(idx + 1, formatted) : formatted);
    });
    return lines.join('\n');
  };

  let mutated = false;
  for (const { list, parsed, isMulti } of matchedLists) {
    if (list.dataset.agyAsklistEnhanced !== 'true') {
      list.dataset.agyAsklistEnhanced = 'true';
      list.dataset.agyAsklistMulti = isMulti ? '1' : '0';
      list.classList?.add('agy-asklist');
      mutated = true;
    }
    const multiNow = list.dataset.agyAsklistMulti === '1';
    for (const entry of parsed) {
      if (entry.li.dataset.agyAskItemEnhanced === 'true') continue;
      mutated = true;
      entry.li.dataset.agyAskItemEnhanced = 'true';
      entry.li.classList?.add('agy-asklist-item');
      entry.li.setAttribute?.('role', multiNow ? 'checkbox' : 'radio');
      entry.li.setAttribute?.('tabindex', '0');

      const selectThis = (e: Event) => {
        e.preventDefault();
        e.stopPropagation();
        if (list.dataset.agyAsklistMulti === '1') {
          const current = Array.isArray(state.get(list)) ? [...state.get(list)!] : [];
          const existsIdx = current.findIndex((item) => item.num === entry.num);
          if (existsIdx >= 0) {
            current.splice(existsIdx, 1);
            entry.li.classList?.remove('agy-asklist-selected');
            entry.li.setAttribute?.('aria-checked', 'false');
          } else {
            current.push(entry);
            entry.li.classList?.add('agy-asklist-selected');
            entry.li.setAttribute?.('aria-checked', 'true');
          }
          if (current.length > 0) state.set(list, current);
          else state.delete(list);
        } else {
          const latest = getMatched().find((m) => m.list === list);
          for (const other of latest ? latest.parsed : parsed) {
            other.li.classList?.remove('agy-asklist-selected');
            other.li.setAttribute?.('aria-checked', 'false');
          }
          entry.li.classList?.add('agy-asklist-selected');
          entry.li.setAttribute?.('aria-checked', 'true');
          state.set(list, [entry]);
        }
        syncBar();
      };

      entry.li.addEventListener?.('click', selectThis);
      entry.li.addEventListener?.('dblclick', (e) => {
        if (list.dataset.agyAsklistMulti === '1') return;
        selectThis(e);
        if (getMatched().length === 1) {
          const payload = buildPayload();
          if (payload) insertTextIntoChatComposer(payload, { replace: true, autoSubmit: true });
        }
      });
      entry.li.addEventListener?.('keydown', (e: Event) => {
        const key = (e as KeyboardEvent).key;
        if (key === 'Enter' || key === ' ') selectThis(e);
      });
    }
  }

  const lastList = matchedLists[matchedLists.length - 1]!.list;
  let bar = container.querySelector<HTMLDivElement>('.agy-asklist-bar');
  if (!bar) {
    bar = createActionBar(getMatched, state, buildPayload, syncBar);
    mutated = true;
  }
  if (lastList.nextElementSibling !== bar) {
    lastList.parentNode?.insertBefore(bar, lastList.nextSibling);
    mutated = true;
  }
  syncBar();
  return mutated;
}
