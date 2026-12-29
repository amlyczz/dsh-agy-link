import {
  ASKLIST_CSS,
  CONVERSATION_MARKDOWN_SELECTOR,
  NON_CONVERSATION_ANCESTOR_SELECTOR,
  belongsToMarkdownContainer,
  clearAskListTimers,
  enhanceBracketedAskLists,
  needsAskListRefresh,
} from './decisions-asklist.ts';
import { EXPLANATORY_LEAD_IN_RE } from './decisions-asklist-parse.ts';
import {
  cancelPendingComposerSubmits,
  insertTextIntoChatComposer,
  type InsertComposerOptions,
} from './decisions-composer.ts';
import { observeBodyMutations } from './dom-observer.ts';
import { translateOr } from './i18n-bridge.ts';
import { isInteractionLocked, onScrollSettle } from './scroll-guard.ts';

export { insertTextIntoChatComposer, type InsertComposerOptions };

// Interactive User Decision & Choice Quick-Actions for dsh-agy-link.
//
// Detects decision sections and choice prompts in model responses (e.g.
// "### 💬 请您拍板：", "### 💬 接下来请您指示：", "### 请选择：")
// and attaches quick-action chip buttons that insert the user's selected choice
// straight into DSH's chat composer.

const DECISION_CSS = `
.agy-decision-container {
  margin: 10px 0 6px 0;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1, rgba(127, 127, 127, 0.04));
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.18));
}

.agy-decision-header {
  font-size: 12px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary, #64748b);
  margin-bottom: 6px;
  display: flex;
  align-items: center;
  gap: 6px;
}

.agy-decision-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.agy-decision-chip {
  background: var(--dsw-alias-bg-layer-2, #ffffff);
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.22));
  color: var(--dsw-alias-label-primary, #1e293b);
  padding: 4px 10px;
  border-radius: 6px;
  cursor: pointer;
  font-size: 12px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  transition: background 0.12s ease, border-color 0.12s ease;
  user-select: none;
  text-align: left;
  max-width: 100%;
}

.agy-decision-chip:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.1));
  border-color: var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.35));
}

.agy-decision-chip.selected {
  background: rgba(37, 99, 235, 0.08);
  border-color: var(--dsw-alias-state-business-primary, #2563eb);
  color: var(--dsw-alias-state-business-primary, #2563eb);
}

.agy-decision-chip-num {
  font-weight: 700;
  opacity: 0.8;
}

.agy-decision-chip-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
` + ASKLIST_CSS;

function injectStyles(): void {
  if (typeof document === 'undefined') return;
  const styleId = 'dsh-agy-link-decisions-css';
  if (document.getElementById(styleId) === null) {
    const st = document.createElement('style');
    st.id = styleId;
    st.textContent = DECISION_CSS;
    const host = document.head ?? document.documentElement;
    if (host) host.appendChild(st);
  }
}

/** Check if text header suggests an actionable decision or choice prompt */
const DECISION_HEADER_REGEX = /(?:请(?:您)?(?:拍板|指示|决定|选择|决策|定夺|确认)|下一步(?:怎么走|安排|计划|行动|可选|建议)?|接下来(?:怎么走|怎么做|安排|可选)|怎么走|怎么选|选哪种|选哪条|可选方案|候选方案|选择方案|待确认|拍板|\b(?:your\s+decision|decision\s+(?:needed|required)|choose\s+(?:one|an?|the|your|from)|please\s+choose)\b|^\s*(?:decision|next\s+steps?|choose)\s*[:：?？]?\s*$)/i;
const PROMPT_PARA_DECISION_RE = /(?:想怎么|选哪|请选择|哪种方案|请.{0,8}(?:确认|拍板|定夺|指示)|直接告诉我|打算怎么|选一种|选一个|先从哪一步|挑一个|怎么处理|怎么走)[^。；.!！]{0,20}[:：?？]\s*$/;

function isDecisionPromptPara(text: string): boolean {
  if (!text || EXPLANATORY_LEAD_IN_RE.test(text)) return false;
  return PROMPT_PARA_DECISION_RE.test(text);
}

function isInterveningPromptPara(text: string): boolean {
  if (!text || EXPLANATORY_LEAD_IN_RE.test(text)) return false;
  return isDecisionPromptPara(text) || /[?？]\s*$/.test(text);
}

/** True when another section boundary (heading, rule, or list) follows `list`. */
function hasSubsequentSection(list: HTMLElement): boolean {
  let sib = list.nextElementSibling;
  while (sib) {
    if (sib.tagName === 'HR' || sib.tagName === 'UL' || sib.tagName === 'OL' || /^H[1-6]$/.test(sib.tagName)) {
      return true;
    }
    sib = sib.nextElementSibling;
  }
  return false;
}

interface ExtractedOption {
  num?: string;
  title: string;
  fullText: string;
}

const activeChipTimers = new Set<ReturnType<typeof setTimeout>>();

function clearChipTimers(): void {
  for (const timer of activeChipTimers) {
    clearTimeout(timer);
  }
  activeChipTimers.clear();
}

/** Extract direct numbered options or choice items from a decision list, ignoring nested sub-lists */
function extractOptionsFromList(container: HTMLElement): ExtractedOption[] {
  const options: ExtractedOption[] = [];
  const directChildren = Array.from(container.children ?? []).filter((el): el is HTMLElement => el.tagName === 'LI');
  const listItems: HTMLElement[] =
    directChildren.length > 0
      ? directChildren
      : Array.from(container.querySelectorAll<HTMLElement>('li'));

  for (let i = 0; i < listItems.length; i++) {
    const li = listItems[i];
    if (!li) continue;
    let rawText = li.textContent ?? '';
    if (typeof li.cloneNode === 'function') {
      const clone = li.cloneNode(true) as HTMLElement;
      if (typeof clone.querySelectorAll === 'function') {
        clone.querySelectorAll('ul, ol').forEach((sub) => sub.remove());
      }
      rawText = clone.textContent ?? '';
    }
    const text = rawText.trim();
    if (!text) continue;

    // Extract title: avoid splitting on timestamps (e.g. 09:44) or in-word hyphens (e.g. Wi-Fi)
    const m = text.match(/^([0-9]+[、.．:]\s*)?(.*?)(?:[：—·]|:(?!\d)|\s-\s|\n|$)/);
    const num = m?.[1]?.trim() ?? `${i + 1}.`;
    let title = m?.[2]?.trim() || text.slice(0, 50);
    if (title.length > 40) title = title.slice(0, 40) + '…';

    options.push({
      num,
      title,
      fullText: text,
    });
  }

  return options;
}

/** Fast deterministic content fingerprint (FNV-1a + length) so same-length replacements never bypass rescans. */
function hashTextFingerprint(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${text.length}:${(h >>> 0).toString(36)}`;
}

function isFullDom(): boolean {
  return typeof document !== 'undefined' && (document as { nodeType?: number }).nodeType === 9;
}

function isConversationMarkdownContainer(el: HTMLElement): boolean {
  if (typeof el.closest === 'function' && el.closest(NON_CONVERSATION_ANCESTOR_SELECTOR) !== null) {
    return false;
  }
  return true;
}

const SELF_INJECTED_DECISION_SELECTOR = '.agy-decision-container, .agy-asklist-bar';

function isSelfInjectedDecisionNode(node: Node): boolean {
  return node.nodeType === 1 && Boolean((node as Element).matches?.(SELF_INJECTED_DECISION_SELECTOR));
}

function isSelfInjectedDecisionMutation(record: MutationRecord): boolean {
  const targetEl = record.target?.nodeType === 1 ? (record.target as Element) : record.target?.parentElement;
  if (targetEl?.closest?.(SELF_INJECTED_DECISION_SELECTOR)) return true;
  if (record.type === 'childList') {
    const added = Array.from(record.addedNodes ?? []);
    const removed = Array.from(record.removedNodes ?? []);
    if (added.length > 0 && removed.length === 0 && added.every(isSelfInjectedDecisionNode)) return true;
  }
  return false;
}

function collectConversationContainersFromMutations(mutations: readonly MutationRecord[]): HTMLElement[] {
  const found = new Set<HTMLElement>();
  const seenClosest = new Set<Element>();
  const scannedRoots = new Set<Element>();

  const checkClosest = (node: Node | null | undefined): void => {
    if (!node) return;
    const el: Element | null =
      node.nodeType === 1
        ? (node as Element)
        : (node.parentElement ?? null);
    if (!el || seenClosest.has(el)) return;
    seenClosest.add(el);
    if (typeof el.closest === 'function') {
      const enclosing = el.closest(CONVERSATION_MARKDOWN_SELECTOR) as HTMLElement | null;
      if (enclosing && isConversationMarkdownContainer(enclosing)) {
        found.add(enclosing);
      }
    }
  };

  // O(depth) ancestor walk instead of O(n^2) `roots.some(r => r.contains(el))`.
  const hasScannedAncestor = (el: Element): boolean => {
    let cur: Element | null = el;
    while (cur !== null) {
      if (scannedRoots.has(cur)) return true;
      cur = cur.parentElement;
    }
    return false;
  };

  for (const record of mutations) {
    if (isSelfInjectedDecisionMutation(record)) continue;
    // Target only needs ancestor lookup; characterData adds no child subtrees.
    checkClosest(record.target);
    if (record.type === 'childList' && record.addedNodes) {
      for (let i = 0; i < record.addedNodes.length; i++) {
        const added = record.addedNodes[i];
        if (!added || added.nodeType !== 1) {
          checkClosest(added);
          continue;
        }
        const el = added as Element;
        checkClosest(el);
        if (!hasScannedAncestor(el)) {
          scannedRoots.add(el);
          if (typeof el.querySelectorAll === 'function') {
            for (const desc of Array.from(el.querySelectorAll<HTMLElement>(CONVERSATION_MARKDOWN_SELECTOR))) {
              if (isConversationMarkdownContainer(desc)) found.add(desc);
            }
          }
        }
      }
    }
  }
  return Array.from(found);
}

/**
 * Scan conversation Markdown containers for decision prompts and `[1][2][3]` ask-lists.
 *
 * IDEMPOTENCE (incident 2026-10-23 — "scroll back and forth = insane flashing"):
 * DSH renders these containers inside a TanStack-Virtual list with dynamic
 * measurement (`measureElement` + `anchorTo:"start"`). Injecting a toolbar
 * changes the measured item height, which makes the virtualizer rewrite
 * scrollTop; the resulting re-render rebuilds the markdown/heading nodes
 * (dropping the per-HEADING guard) and this scanner injected the toolbar
 * again — growth on every scroll pass, i.e. a flashing flywheel.
 *
 * Scope is strictly restricted to conversation Markdown containers
 * (`div[class*="_markdown_"], [data-markdown-variant]`) outside settings/dialogs/nav.
 */
function buildDecisionChipBox(
  targetList: HTMLElement,
  headingText: string,
  options: readonly ExtractedOption[],
): HTMLDivElement {
  const box = document.createElement('div');
  box.className = 'agy-decision-container';

  const header = document.createElement('div');
  header.className = 'agy-decision-header';
  const headerLabel = document.createElement('span');
  headerLabel.textContent = COPY.quickFill();
  header.appendChild(headerLabel);
  box.appendChild(header);

  const chips = document.createElement('div');
  chips.className = 'agy-decision-chips';
  chips.setAttribute?.('role', 'group');
  chips.setAttribute?.('aria-label', headingText.slice(0, 120));

  options.forEach((opt, optIdx) => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'agy-decision-chip';
    chip.title = COPY.insertTooltip(opt.fullText);

    const numSpan = document.createElement('span');
    numSpan.className = 'agy-decision-chip-num';
    numSpan.textContent = opt.num ?? '👉';

    const textSpan = document.createElement('span');
    textSpan.className = 'agy-decision-chip-text';
    textSpan.textContent = opt.title;

    chip.appendChild(numSpan);
    chip.appendChild(textSpan);

    chip.onclick = (e) => {
      e.stopPropagation();
      // Re-read the live list item so mid-stream text updates never send stale text.
      const liveOpt = extractOptionsFromList(targetList)[optIdx] ?? opt;
      const cleanText = liveOpt.fullText.replace(/^[0-9]+[、.．:]\s*/, '').trim();
      const insertPayload = COPY.insertPayload((liveOpt.num ? liveOpt.num + ' ' : '') + cleanText);
      insertTextIntoChatComposer(insertPayload);

      chip.classList.add('selected');
      const timer = setTimeout(() => {
        activeChipTimers.delete(timer);
        if (chip.isConnected) chip.classList.remove('selected');
      }, 1200);
      activeChipTimers.add(timer);
    };
    chips.appendChild(chip);
  });

  box.appendChild(chips);
  return box;
}

let decisionOwnerSeq = 0;

function decisionOwnerId(heading: HTMLElement): string {
  if (!heading.dataset.agyDecisionId) {
    heading.dataset.agyDecisionId = `d${++decisionOwnerSeq}-${Math.random().toString(36).slice(2, 8)}`;
  }
  return heading.dataset.agyDecisionId;
}

/** Remove legacy decision cards whose heading/list disappeared or became an ask-list. */
function removeOrphanDecisionCards(container: HTMLElement, keptOwners: Set<string>): boolean {
  let removed = false;
  for (const card of Array.from(container.querySelectorAll<HTMLElement>('.agy-decision-container'))) {
    if (!belongsToMarkdownContainer(card, container)) continue;
    const owner = card.dataset.agyDecisionOwner;
    if (owner !== undefined && keptOwners.has(owner)) continue;
    card.remove();
    removed = true;
  }
  return removed;
}

function enhanceLegacyDecisionHeadings(container: HTMLElement): boolean {
  const headingSelector = isFullDom() ? 'h2, h3, h4, p > strong, p' : 'h2, h3, h4, p > strong';
  const headings = container.querySelectorAll<HTMLElement>(headingSelector);
  let attached = false;
  const keptOwners = new Set<string>();
  for (let j = 0; j < headings.length; j++) {
    const heading = headings[j];
    if (!heading || !belongsToMarkdownContainer(heading, container)) continue;
    if (
      typeof heading.closest === 'function' &&
      heading.closest(`pre, code, .agy-decision-container, .agy-asklist, ${NON_CONVERSATION_ANCESTOR_SELECTOR}`)
    ) {
      continue;
    }
    const headingText = (heading.textContent ?? '').trim();
    if (!headingText) continue;
    const isPlainPara = heading.tagName === 'P';
    if (isPlainPara ? !isDecisionPromptPara(headingText) : !DECISION_HEADER_REGEX.test(headingText)) {
      continue;
    }

    const blockAnchor = heading.tagName === 'STRONG' && heading.parentElement?.tagName === 'P'
      ? heading.parentElement
      : heading;
    let sibling = blockAnchor.nextElementSibling;
    let targetList: HTMLElement | null = null;
    while (sibling) {
      if (sibling.tagName === 'OL' || (!isPlainPara && sibling.tagName === 'UL')) {
        targetList = sibling as HTMLElement;
        break;
      }
      if (isPlainPara || sibling.tagName === 'HR' || /^H[1-6]$/.test(sibling.tagName)) break;
      if (sibling.tagName === 'P') {
        const leadText = (sibling.textContent ?? '').trim();
        if (leadText && !isInterveningPromptPara(leadText)) break;
      }
      sibling = sibling.nextElementSibling;
    }

    if (!targetList || targetList.dataset?.agyAsklistEnhanced === 'true') continue;
    if (hasSubsequentSection(targetList)) continue;
    if (!belongsToMarkdownContainer(targetList, container)) continue;
    if (typeof targetList.closest === 'function' && targetList.closest(`pre, code, ${NON_CONVERSATION_ANCESTOR_SELECTOR}`)) {
      continue;
    }

    const options = extractOptionsFromList(targetList);
    const nextSib = targetList.nextElementSibling as HTMLElement | null;
    const hasCardAfter = Boolean(nextSib && nextSib.className?.includes('agy-decision-container'));
    const ownerId = decisionOwnerId(heading);
    if (options.length === 0 || (isPlainPara && (options.length < 2 || options.length > 6))) {
      if (targetList.dataset) {
        delete targetList.dataset.agyDecisionCount;
        delete targetList.dataset.agyDecisionSig;
      }
      delete heading.dataset.agyDecisionAttached;
      continue;
    }

    const optionSig = hashTextFingerprint(options.map((o) => `${o.num ?? ''}\0${o.title}\0${o.fullText}`).join('\n'));
    if (hasCardAfter && targetList.dataset?.agyDecisionSig === optionSig) {
      heading.dataset.agyDecisionAttached = 'true';
      nextSib!.dataset.agyDecisionOwner = ownerId;
      keptOwners.add(ownerId);
      continue;
    }
    if (hasCardAfter && nextSib && typeof nextSib.remove === 'function') nextSib.remove();

    heading.dataset.agyDecisionAttached = 'true';
    if (targetList.dataset) {
      targetList.dataset.agyDecisionCount = String(options.length);
      targetList.dataset.agyDecisionSig = optionSig;
    }
    attached = true;
    const box = buildDecisionChipBox(targetList, headingText, options);
    box.dataset.agyDecisionOwner = ownerId;
    keptOwners.add(ownerId);
    targetList.parentNode?.insertBefore(box, targetList.nextSibling);
  }
  if (removeOrphanDecisionCards(container, keptOwners)) attached = true;
  return attached;
}

export function scanAndEnhanceDecisions(
  targets?: Iterable<HTMLElement>,
  opts?: { forceAskCheck?: boolean },
): void {
  if (typeof document === 'undefined' || isInteractionLocked()) return;

  const markdownContainers = targets
    ? Array.from(targets).filter((c) => c && c.isConnected !== false && isConversationMarkdownContainer(c))
    : Array.from(document.querySelectorAll<HTMLElement>(CONVERSATION_MARKDOWN_SELECTOR)).filter(
        isConversationMarkdownContainer,
      );

  for (const container of markdownContainers) {
    if (!container) continue;
    const rawText = container.textContent ?? '';
    const fp = String(rawText.length);
    const contentHash = hashTextFingerprint(rawText);
    const prevHash = container.dataset.agyDecisionsHash;
    const contentUnchanged =
      container.dataset.agyDecisionsFp === fp && (prevHash === undefined || prevHash === contentHash);
    const askNeedsRefresh =
      isFullDom() && (opts?.forceAskCheck === true || needsAskListRefresh(container));
    if (!askNeedsRefresh && container.dataset.agyDecisionsScanned === 'true' && contentUnchanged) {
      continue;
    }

    if (container.dataset.agyDecisionsFp !== fp) container.dataset.agyDecisionsFp = fp;
    if (container.dataset.agyDecisionsHash !== contentHash) container.dataset.agyDecisionsHash = contentHash;

    const askMutated = enhanceBracketedAskLists(container);
    const existingDecisionBox = container.querySelector('.agy-decision-container');
    if (
      existingDecisionBox &&
      belongsToMarkdownContainer(existingDecisionBox as HTMLElement, container) &&
      container.dataset.agyDecisionsScanned !== 'true'
    ) {
      container.dataset.agyDecisionsScanned = 'true';
      const afterText = container.textContent ?? '';
      const afterFp = String(afterText.length);
      const afterHash = hashTextFingerprint(afterText);
      if (container.dataset.agyDecisionsFp !== afterFp) container.dataset.agyDecisionsFp = afterFp;
      if (container.dataset.agyDecisionsHash !== afterHash) container.dataset.agyDecisionsHash = afterHash;
      continue;
    }

    const legacyMutated = enhanceLegacyDecisionHeadings(container);
    if (container.dataset.agyDecisionsScanned !== 'true') container.dataset.agyDecisionsScanned = 'true';
    if (askMutated || legacyMutated) {
      const finalText = container.textContent ?? '';
      const finalFp = String(finalText.length);
      const finalHash = hashTextFingerprint(finalText);
      if (container.dataset.agyDecisionsFp !== finalFp) container.dataset.agyDecisionsFp = finalFp;
      if (container.dataset.agyDecisionsHash !== finalHash) container.dataset.agyDecisionsHash = finalHash;
    }
  }
}

let decisionChipsDispose: (() => void) | null = null;
let decisionScanTimer: ReturnType<typeof setTimeout> | null = null;
let unbindDecisionSettle: (() => void) | null = null;
const pendingContainers = new Set<HTMLElement>();
let pendingFullScan = false;

function scheduleDecisionScan(delayMs = 100): void {
  if (isInteractionLocked()) return;
  if (decisionScanTimer !== null) return;
  decisionScanTimer = setTimeout(() => {
    decisionScanTimer = null;
    if (isInteractionLocked()) return;
    if (pendingFullScan) {
      pendingFullScan = false;
      pendingContainers.clear();
      scanAndEnhanceDecisions();
      return;
    }
    if (pendingContainers.size === 0) return;
    const batch = Array.from(pendingContainers);
    pendingContainers.clear();
    scanAndEnhanceDecisions(batch, { forceAskCheck: true });
  }, delayMs);
}

function handleBodyMutations(mutations: readonly MutationRecord[]): void {
  const affected = collectConversationContainersFromMutations(mutations);
  if (affected.length === 0) return;
  for (const c of affected) pendingContainers.add(c);
  scheduleDecisionScan(80);
}

/** Chip copy: localized through the shared bridge (issue #153). */
const COPY = {
  quickFill: () => translateOr('decision.quickFill', '💬 Click an option to fill it in:'),
  insertTooltip: (text: string) => translateOr('decision.insertTooltip', 'Insert: {text}', { text }),
  insertPayload: (choice: string) => translateOr('decision.insertPayload', 'I choose {choice}', { choice }),
};

export function installDecisionChips(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {};
  // Same lifecycle contract as installImageEnhancer: a reload replaces the
  // handler instead of accumulating one per plugin load.
  decisionChipsDispose?.();
  injectStyles();

  const unbindBody = observeBodyMutations(
    (mutations) => handleBodyMutations(mutations),
    () => scanAndEnhanceDecisions(),
  );

  unbindDecisionSettle = onScrollSettle(() => {
    pendingFullScan = true;
    scheduleDecisionScan(200);
  });

  const dispose = (): void => {
    unbindBody();
    if (unbindDecisionSettle !== null) {
      unbindDecisionSettle();
      unbindDecisionSettle = null;
    }
    if (decisionScanTimer !== null) {
      clearTimeout(decisionScanTimer);
      decisionScanTimer = null;
    }
    pendingContainers.clear();
    pendingFullScan = false;
    clearChipTimers();
    clearAskListTimers();
    cancelPendingComposerSubmits();
    // Remove every card this installer injected so toggling showDecisionChips
    // off leaves no leftover UI (#404).
    try {
      for (const el of Array.from(document.querySelectorAll<HTMLElement>('.agy-decision-container, .agy-asklist-bar'))) el.remove();
    } catch (err) { void err; }
    if (decisionChipsDispose === dispose) decisionChipsDispose = null;
  };
  decisionChipsDispose = dispose;
  return dispose;
}
