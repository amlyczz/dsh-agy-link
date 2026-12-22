// Pure DOM parsing & lossless inline-paragraph conversion for `[1][2][3]` ask-lists.

export const CONVERSATION_MARKDOWN_SELECTOR =
  'div[class*="_markdown_"], div[class$="_markdown"], div[class*="_markdown "], [data-markdown-variant]';
export const NON_CONVERSATION_ANCESTOR_SELECTOR =
  'nav, aside, [role="dialog"], [role="menu"], [role="listbox"], .agy-modal-scrim, .agy-settings-root';

export const BRACKET_OPT_RE =
  /^\s*(?:[-*•+]\s*)?(?:\[(\d{1,2}[a-zA-Z]?|[A-WYZ]\d?|[a-wyz]\d)\]|【(\d{1,2}[a-zA-Z]?|[A-WYZ]\d?|[a-wyz]\d)】)\s*([\s\S]+)$/;
const MULTI_SELECT_HINT_RE = /(?:多选|可复选|复选|全选|哪几项|哪几个|哪些|select\s+all|multiple|choose\s+all)/i;
const ASK_PROMPT_HINT_RE =
  /(?:[?？]|请(?:选择|拍板|指示|决定|确认|回复|选|挑)|选哪|哪[个种条项几]|怎么[走选办处理]|打算|想怎么|choose|select\s+(?:one|an?|the|all|your|from)|pick\s+(?:one|an?|the|your)|prefer|which\s+(?:one|approach|option)|reply\s+with|let\s+me\s+know)/i;
export const EXPLANATORY_LEAD_IN_RE =
  /(?:分为|分成|可分为|可分成|包含|包括|属于|归为|常见有|主要有|大致有|两类|三类|几类|分类|两种情况|三种情况|几种情况|种类型|类情况|以下说明|如下说明|\b(?:fall(?:s|ing)?\s+into|divided\s+into|categor(?:y|ies)|types?\s+of|consists?\s+of|includes?\s+the\s+following)\b)/i;
const REFERENCES_HINT_RE =
  /^\s*(?:references?|bibliography|citations?|footnotes?|参考(?:文献|资料)|引用|脚注)\s*[:：]?\s*$/i;
const PRIORITY_TAG_RE = /^[ps]\d$/i;
const REPORT_BLOCK_TAG_SELECTOR = 'pre, table, blockquote';

export interface ParsedAskItem {
  li: HTMLElement;
  num: string;
  text: string;
  raw: string;
}

export interface MatchedAskList {
  list: HTMLElement;
  parsed: ParsedAskItem[];
  isMulti: boolean;
}

export function isInsideIgnoredContainer(el: HTMLElement, selector: string): boolean {
  return typeof el.closest === 'function' && el.closest(selector) !== null;
}

/** True only when `el`'s nearest conversation-markdown ancestor is `container` itself. */
export function belongsToMarkdownContainer(el: HTMLElement, container: HTMLElement): boolean {
  if (typeof el.closest !== 'function') return true;
  const nearest = el.closest(CONVERSATION_MARKDOWN_SELECTOR);
  return nearest === null || nearest === container;
}

export function directListItems(list: HTMLElement): HTMLElement[] {
  const children = Array.from(list.children ?? []);
  return children.filter((el): el is HTMLElement => el.tagName === 'LI');
}

export function parseAskItemFromLi(li: HTMLElement): ParsedAskItem | null {
  const raw = (li.textContent ?? '').trim();
  const m = BRACKET_OPT_RE.exec(raw);
  if (!m) return null;
  return { li, num: m[1] || m[2] || '', text: (m[3] ?? '').trim(), raw };
}

type LinePart = Node | string;
interface ParagraphLine {
  parts: LinePart[];
  text: string;
  hasElement: boolean;
}

function splitParagraphIntoLines(p: HTMLElement): ParagraphLine[] | null {
  const lines: LinePart[][] = [[]];
  for (const child of Array.from(p.childNodes ?? [])) {
    if (child.nodeType === 1 && (child as Element).tagName === 'BR') {
      lines.push([]);
      continue;
    }
    if (child.nodeType === 3) {
      const value = child.textContent ?? '';
      if (value.includes('\n')) {
        const pieces = value.split(/\r?\n/);
        for (let i = 0; i < pieces.length; i++) {
          if (i > 0) lines.push([]);
          if (pieces[i] !== '') lines[lines.length - 1]!.push(pieces[i]!);
        }
      } else if (value !== '') {
        lines[lines.length - 1]!.push(child);
      }
      continue;
    }
    if (child.nodeType === 1) {
      const el = child as Element;
      // Avoid splitting through inline wrappers that themselves contain line breaks.
      if (el.querySelector?.('br') || /\r?\n/.test(el.textContent ?? '')) {
        return null;
      }
      lines[lines.length - 1]!.push(child);
      continue;
    }
    lines[lines.length - 1]!.push(child);
  }
  return lines
    .map((parts) => {
      const text = parts
        .map((part) => (typeof part === 'string' ? part : (part.textContent ?? '')))
        .join('')
        .trim();
      const hasElement = parts.some((part) => typeof part !== 'string' && part.nodeType === 1);
      return { parts, text, hasElement };
    })
    .filter((line) => line.text.length > 0 || line.hasElement);
}

function hasQuestionContextForParagraph(p: HTMLElement, leadLines: ParagraphLine[]): boolean {
  const leadText = leadLines.map((l) => l.text).join('\n').trim();
  if (leadText !== '') {
    if (REFERENCES_HINT_RE.test(leadText)) return false;
    return ASK_PROMPT_HINT_RE.test(leadText);
  }
  let prev = p.previousElementSibling;
  while (prev) {
    const txt = (prev.textContent ?? '').trim();
    if (txt) {
      if (REFERENCES_HINT_RE.test(txt)) return false;
      return ASK_PROMPT_HINT_RE.test(txt);
    }
    prev = prev.previousElementSibling;
  }
  return false;
}

function appendLineParts(target: HTMLElement, parts: LinePart[]): void {
  for (const part of parts) {
    if (typeof part === 'string') {
      target.appendChild(document.createTextNode(part));
    } else {
      target.appendChild(part);
    }
  }
}

function buildPreservedParagraph(lines: ParagraphLine[]): HTMLParagraphElement {
  const para = document.createElement('p');
  lines.forEach((line, idx) => {
    if (idx > 0) para.appendChild(document.createElement('br'));
    appendLineParts(para, line.parts);
  });
  return para;
}


/**
 * React attaches fiber/props markers to every host DOM node it owns. Moving or
 * replacing such nodes behind React's back corrupts reconciliation: later
 * streamed updates land in detached nodes. Inline paragraph conversion must
 * only touch static HTML that React does not manage.
 */
function isReactManagedElement(el: Element): boolean {
  return Object.keys(el).some(
    (key) =>
      key.startsWith('__reactFiber$') ||
      key.startsWith('__reactProps$') ||
      key.startsWith('__reactInternalInstance$'),
  );
}

/**
 * Safely convert inline `[1] ... <br> [2] ...` choice blocks inside `<p>` into
 * a semantic `<ul>` without losing trailing lines, destroying inline markup
 * (`<a>`, `<strong>`, `<code>`), calling `innerText`, or touching non-question prose.
 */
export function convertInlineBracketParagraphs(container: HTMLElement): void {
  if (typeof document === 'undefined' || typeof container.querySelectorAll !== 'function') return;
  const paras = Array.from(container.querySelectorAll<HTMLElement>('p'));
  for (const p of paras) {
    if (p.dataset?.agyAskParaConverted === 'true') continue;
    if (!belongsToMarkdownContainer(p, container)) continue;
    if (
      isInsideIgnoredContainer(
        p,
        `pre, code, blockquote, .agy-asklist, .agy-asklist-bar, ${NON_CONVERSATION_ANCESTOR_SELECTOR}`,
      )
    ) {
      continue;
    }
    if (typeof p.replaceWith !== 'function') continue;
    if (isReactManagedElement(p)) continue;

    // Pure textContent check — never read innerText during streaming to avoid forced reflow.
    const rawText = p.textContent ?? '';
    if (!/\[1\]|【1】/.test(rawText)) continue;

    const lines = splitParagraphIntoLines(p);
    if (!lines || lines.length < 2) continue;

    // Locate the first contiguous `[1], [2], ...` sequential block.
    const startIdx = lines.findIndex((line) => {
      const m = BRACKET_OPT_RE.exec(line.text);
      return m !== null && (m[1] || m[2]) === '1';
    });
    if (startIdx < 0) continue;

    let endIdx = startIdx;
    let expectedNum = 1;
    while (endIdx < lines.length) {
      const m = BRACKET_OPT_RE.exec(lines[endIdx]!.text);
      const num = m ? Number(m[1] || m[2]) : NaN;
      if (!m || num !== expectedNum) break;
      expectedNum++;
      endIdx++;
    }
    if (endIdx - startIdx < 2) continue;

    const leadLines = lines.slice(0, startIdx);
    if (!hasQuestionContextForParagraph(p, leadLines)) continue;

    const optLines = lines.slice(startIdx, endIdx);
    const tailLines = lines.slice(endIdx);

    p.dataset.agyAskParaConverted = 'true';
    const frag = document.createDocumentFragment();
    if (leadLines.length > 0) {
      frag.appendChild(buildPreservedParagraph(leadLines));
    }

    const ul = document.createElement('ul');
    for (const line of optLines) {
      const li = document.createElement('li');
      appendLineParts(li, line.parts);
      ul.appendChild(li);
    }
    frag.appendChild(ul);

    if (tailLines.length > 0) {
      frag.appendChild(buildPreservedParagraph(tailLines));
    }
    p.replaceWith(frag);
  }
}

function isAskListMultiSelect(list: HTMLElement): boolean {
  let prev = list.previousElementSibling;
  let nonEmpty = 0;
  let steps = 0;
  while (prev && steps < 8 && nonEmpty < 4) {
    // Stop at a previous list or action-bar boundary so multi-select hints never leak across questions.
    if (prev.tagName === 'UL' || prev.tagName === 'OL' || prev.classList?.contains('agy-asklist-bar')) {
      break;
    }
    const txt = (prev.textContent ?? '').trim();
    if (txt) {
      nonEmpty++;
      if (MULTI_SELECT_HINT_RE.test(txt)) return true;
    }
    if (/^H[1-6]$/.test(prev.tagName)) break;
    prev = prev.previousElementSibling;
    steps++;
  }
  return false;
}

type ListPromptContext = 'blocked' | 'ask' | 'neutral';

function classifyListPromptContext(list: HTMLElement): ListPromptContext {
  let prev = list.previousElementSibling;
  let steps = 0;
  let nonEmpty = 0;
  let sawAsk = false;
  while (prev && steps < 6 && nonEmpty < 3) {
    if (prev.tagName === 'UL' || prev.tagName === 'OL' || prev.tagName === 'HR' || prev.classList?.contains('agy-asklist-bar')) {
      break;
    }
    const txt = (prev.textContent ?? '').trim();
    if (txt) {
      nonEmpty++;
      if (nonEmpty === 1 && REFERENCES_HINT_RE.test(txt)) return 'blocked';
      if (EXPLANATORY_LEAD_IN_RE.test(txt)) return 'blocked';
      if (ASK_PROMPT_HINT_RE.test(txt)) sawAsk = true;
    }
    if (/^H[1-6]$/.test(prev.tagName)) break;
    prev = prev.previousElementSibling;
    steps++;
  }
  return sawAsk ? 'ask' : 'neutral';
}

export function getAskListHeadingLabel(list: HTMLElement): string {
  let prev = list.previousElementSibling;
  let steps = 0;
  while (prev && steps < 3) {
    const txt = (prev.textContent ?? '').trim();
    if (txt) return txt.slice(0, 120);
    prev = prev.previousElementSibling;
    steps++;
  }
  return 'Options';
}

function isLikelyReportList(parsed: readonly ParsedAskItem[], ctx: ListPromptContext): boolean {
  const seenKeys = new Set<string>();
  let hasPriorityTag = false;
  let hasNonNumeric = false;
  let hasNestedList = false;
  for (const item of parsed) {
    const key = item.num.toLowerCase();
    if (seenKeys.has(key)) return true;
    seenKeys.add(key);
    if (item.li.querySelector?.(REPORT_BLOCK_TAG_SELECTOR)) return true;
    if (PRIORITY_TAG_RE.test(item.num)) hasPriorityTag = true;
    if (!/^\d+$/.test(item.num)) hasNonNumeric = true;
    if (item.li.querySelector?.('ul, ol')) hasNestedList = true;
  }
  // Priority/severity badges ([P0]/[P1]/[P2], [S0]/[S1]) and nested non-numeric outlines
  // are findings/reports unless an explicit question prompt precedes the list.
  if (ctx !== 'ask' && (hasPriorityTag || (hasNonNumeric && hasNestedList))) return true;
  return false;
}

export function parseBracketLists(container: HTMLElement): MatchedAskList[] {
  const lists = Array.from(container.querySelectorAll<HTMLElement>('ul, ol'));
  const matched: MatchedAskList[] = [];
  for (const list of lists) {
    if (!belongsToMarkdownContainer(list, container)) continue;
    if (isInsideIgnoredContainer(list, `pre, code, ${NON_CONVERSATION_ANCESTOR_SELECTOR}`)) continue;
    const ctx = classifyListPromptContext(list);
    if (ctx === 'blocked') continue;
    const parsed: ParsedAskItem[] = [];
    for (const li of directListItems(list)) {
      const item = parseAskItemFromLi(li);
      if (item) parsed.push(item);
    }
    if (parsed.length >= 2 && !isLikelyReportList(parsed, ctx)) {
      matched.push({ list, parsed, isMulti: isAskListMultiSelect(list) });
    }
  }
  return matched;
}
