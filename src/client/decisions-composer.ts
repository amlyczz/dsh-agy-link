// Chat composer discovery, React 18 controlled-input insertion, and submit trigger.

export interface InsertComposerOptions {
  /** Replace existing composer content instead of inserting at the cursor. */
  replace?: boolean;
  /** Submit the composer after inserting text. */
  autoSubmit?: boolean;
  /** Called after a scheduled autoSubmit attempt with whether submission was actually accepted. */
  onSubmitResult?: (submitted: boolean) => void;
}

interface TrackedInput extends HTMLElement {
  _valueTracker?: { setValue?: (value: string) => void };
}

interface PendingSubmitEntry {
  timer: ReturnType<typeof setTimeout> | null;
  raf: number | null;
  onResult?: (submitted: boolean) => void;
}

const pendingSubmits = new Map<HTMLElement, PendingSubmitEntry>();

const SEND_HINT_RE = /(?:^|\b)(send|submit|发送|提交)(?:\b|$)/i;
const NON_SEND_HINT_RE = /(?:cancel|stop|abort|attach|upload|mic|voice|停止|取消|附件|上传|语音)/i;

function isEnabledComposerNode(el: Element): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') return false;
  if ('readOnly' in el && (el as HTMLTextAreaElement | HTMLInputElement).readOnly) return false;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none') {
      return false;
    }
  }
  return true;
}

function hasVisibleRect(el: HTMLElement): boolean {
  if (typeof el.getBoundingClientRect !== 'function') return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function readComposerValue(inputEl: HTMLElement): string {
  if (inputEl instanceof HTMLTextAreaElement || inputEl instanceof HTMLInputElement) {
    return inputEl.value ?? '';
  }
  return inputEl.textContent ?? '';
}

/** Check whether the active chat composer currently contains non-empty user draft text. */
export function hasComposerDraft(): boolean {
  const inputEl = findChatComposerInput();
  if (!inputEl) return false;
  return readComposerValue(inputEl).trim().length > 0;
}

/** Check whether an auto-submit is currently in flight for the given (or active) composer. */
export function isComposerSubmitInFlight(inputEl?: HTMLElement | null): boolean {
  const target = inputEl ?? findChatComposerInput();
  if (!target) return false;
  return pendingSubmits.has(target);
}

/** Cancel all pending scheduled auto-submit timers (for plugin dispose / test teardown). */
export function cancelPendingComposerSubmits(): void {
  for (const [, entry] of pendingSubmits) {
    if (entry.timer !== null) clearTimeout(entry.timer);
    if (entry.raf !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(entry.raf);
    }
  }
  pendingSubmits.clear();
}

/** Locate the active bottom chat composer input (supports both real browsers and jsdom). */
export function findChatComposerInput(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const selectors = [
    '[data-composer-input]',
    'textarea[data-testid*="composer"]',
    '[data-composer] textarea',
    '[data-composer] [role="textbox"][contenteditable="true"]',
    '[role="textbox"][contenteditable="true"]',
    'textarea',
  ];
  for (const sel of selectors) {
    const enabled = Array.from(document.querySelectorAll(sel)).filter(isEnabledComposerNode);
    if (enabled.length === 0) continue;
    const laidOut = enabled.filter(hasVisibleRect);
    if (laidOut.length > 0) {
      laidOut.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
      return laidOut[0] ?? null;
    }
    return enabled[enabled.length - 1] ?? null;
  }
  return null;
}

function findComposerScope(inputEl: HTMLElement): ParentNode | null {
  if (typeof inputEl.closest === 'function') {
    const container = inputEl.closest('form, [data-composer], [data-testid*="composer"], [class*="composer"], [class*="Composer"]');
    if (container) return container;
  }
  return inputEl.parentElement ?? null;
}

function isComposerSendButton(btn: HTMLButtonElement): boolean {
  if (!isEnabledComposerNode(btn) || btn.disabled) return false;
  if (typeof btn.closest === 'function' && btn.closest('.agy-asklist-bar, .agy-decision-container, .agy-tv-question-wrap')) {
    return false;
  }
  const attrHint = `${btn.getAttribute('aria-label') ?? ''} ${btn.getAttribute('title') ?? ''} ${btn.getAttribute('data-testid') ?? ''}`;
  const textHint = (btn.textContent ?? '').trim();
  const combined = `${attrHint} ${textHint}`;
  if (NON_SEND_HINT_RE.test(combined)) return false;

  if (btn.type === 'submit' || btn.hasAttribute('data-composer-send')) return true;
  if (SEND_HINT_RE.test(attrHint)) return true;
  if (/^(?:send|submit|发送|提交)$/i.test(textHint)) return true;
  return false;
}

/**
 * Click the nearest enabled composer send button inside the composer scope,
 * or dispatch Enter and return `true` only when a handler actually accepts it.
 */
export function triggerChatComposerSubmit(inputEl: HTMLElement): boolean {
  if (!inputEl || typeof document === 'undefined' || inputEl.isConnected === false) return false;
  const scope = findComposerScope(inputEl);
  if (scope) {
    const buttons = Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).filter(isComposerSendButton);
    if (buttons.length > 0) {
      const laidOut = buttons.filter(hasVisibleRect);
      const target = laidOut.length > 0 ? laidOut[laidOut.length - 1] : buttons[buttons.length - 1];
      if (target) {
        target.click();
        return true;
      }
    }
  }

  const beforeVal = readComposerValue(inputEl).trim();
  inputEl.focus();
  const evInit: KeyboardEventInit = {
    key: 'Enter',
    code: 'Enter',
    bubbles: true,
    cancelable: true,
  };
  const keydownAccepted = !inputEl.dispatchEvent(new KeyboardEvent('keydown', evInit));
  inputEl.dispatchEvent(new KeyboardEvent('keypress', evInit));
  inputEl.dispatchEvent(new KeyboardEvent('keyup', evInit));
  const afterVal = readComposerValue(inputEl).trim();
  const clearedByHandler = beforeVal !== '' && afterVal === '';
  return keydownAccepted || clearedByHandler;
}

function scheduleAutoSubmit(inputEl: HTMLElement, onSubmitResult?: (submitted: boolean) => void): void {
  const entry: PendingSubmitEntry = { timer: null, raf: null, onResult: onSubmitResult };
  pendingSubmits.set(inputEl, entry);

  const fire = () => {
    entry.raf = null;
    if (pendingSubmits.get(inputEl) !== entry) return;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (pendingSubmits.get(inputEl) === entry) {
        pendingSubmits.delete(inputEl);
      }
      const sent = triggerChatComposerSubmit(inputEl);
      entry.onResult?.(sent);
    }, 60);
  };

  if (typeof requestAnimationFrame === 'function') {
    entry.raf = requestAnimationFrame(fire);
  } else {
    fire();
  }
}

/**
 * Insert text directly into DSH's chat composer.
 * Handles both native `<textarea>`/`<input>` (via React 18 native value setter
 * + `_valueTracker` sync) and `contenteditable` / Lexical editors (failing
 * closed without corrupting editor state when `execCommand` is unsupported).
 */
export function insertTextIntoChatComposer(text: string, opts: InsertComposerOptions = {}): boolean {
  if (typeof document === 'undefined' || !text) return false;
  const inputEl = findChatComposerInput();
  if (!inputEl) return false;

  const replace = opts.replace === true;
  const autoSubmit = opts.autoSubmit === true;
  if (autoSubmit && pendingSubmits.has(inputEl)) {
    return false;
  }

  inputEl.focus();

  if (inputEl instanceof HTMLTextAreaElement || inputEl instanceof HTMLInputElement) {
    const proto = inputEl instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    const prevVal = inputEl.value ?? '';
    let nextVal = text;
    if (!replace && prevVal !== '') {
      const start = inputEl.selectionStart ?? prevVal.length;
      const end = inputEl.selectionEnd ?? prevVal.length;
      const sep = start === prevVal.length && prevVal.trim() !== '' && !/\s$/.test(prevVal) ? '\n' : '';
      nextVal = prevVal.slice(0, start) + sep + text + prevVal.slice(end);
    }
    const tracker = (inputEl as TrackedInput)._valueTracker;
    if (tracker && typeof tracker.setValue === 'function') {
      tracker.setValue(prevVal);
    }
    if (nativeSetter) nativeSetter.call(inputEl, nextVal);
    else inputEl.value = nextVal;
    try {
      inputEl.setSelectionRange(nextVal.length, nextVal.length);
    } catch {
      // ignore unsupported selectionRange
    }
    if (typeof InputEvent === 'function') {
      inputEl.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    } else {
      inputEl.dispatchEvent(new Event('input', { bubbles: true }));
    }
    inputEl.dispatchEvent(new Event('change', { bubbles: true }));
    if (autoSubmit) scheduleAutoSubmit(inputEl, opts.onSubmitResult);
    return true;
  }

  // Lexical / ContentEditable branch: only use editor-supported insertion paths.
  // When `execCommand` fails (or when `autoSubmit` is requested without a
  // supported editor command), fail closed and never mutate `textContent` +
  // auto-submit, which desynchronizes React/Lexical state and sends stale/empty text.
  const hasExecCommand = typeof document.execCommand === 'function';
  const existing = readComposerValue(inputEl);
  const insertStr = !replace && existing.trim() !== '' && !/\s$/.test(existing) ? `\n${text}` : text;
  if (hasExecCommand) {
    try {
      const sel = typeof window !== 'undefined' ? window.getSelection?.() : null;
      if (sel && typeof document.createRange === 'function') {
        const range = document.createRange();
        range.selectNodeContents(inputEl);
        if (!replace) range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      if (document.execCommand('insertText', false, insertStr)) {
        if (autoSubmit) scheduleAutoSubmit(inputEl, opts.onSubmitResult);
        return true;
      }
    } catch {
      // fall through to fail closed
    }
    return false;
  }

  // Non-autoSubmit fallback for minimal DOM environments without `execCommand`
  // (never allowed to auto-submit).
  if (autoSubmit) return false;
  const trimmedExisting = existing.trim();
  inputEl.textContent = replace || !trimmedExisting ? text : `${trimmedExisting}\n${text}`;
  if (typeof InputEvent === 'function') {
    inputEl.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
  } else {
    inputEl.dispatchEvent(new Event('input', { bubbles: true }));
  }
  return true;
}
