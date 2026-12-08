// Chat composer discovery, React 18 controlled-input insertion, and submit trigger.

export interface InsertComposerOptions {
  /** Replace existing composer content instead of inserting at the cursor. */
  replace?: boolean;
  /** Submit the composer after inserting text. */
  autoSubmit?: boolean;
}

interface TrackedInput extends HTMLElement {
  _valueTracker?: { setValue?: (value: string) => void };
}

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

/** Click the nearest enabled composer send button, or dispatch Enter as a fallback. */
export function triggerChatComposerSubmit(inputEl: HTMLElement): boolean {
  if (!inputEl || typeof document === 'undefined') return false;
  const scope: ParentNode =
    (typeof inputEl.closest === 'function'
      ? inputEl.closest('form, [data-composer], [class*="composer"], [class*="Composer"]')
      : null) ??
    inputEl.parentElement?.parentElement ??
    document;

  const buttons = Array.from(scope.querySelectorAll('button')).filter((btn) => {
    if (!isEnabledComposerNode(btn)) return false;
    if ((btn as HTMLButtonElement).disabled) return false;
    if ((btn as HTMLButtonElement).type === 'submit') return true;
    const hint = `${btn.getAttribute('aria-label') ?? ''} ${btn.getAttribute('title') ?? ''} ${btn.getAttribute('data-testid') ?? ''} ${btn.textContent ?? ''}`.toLowerCase();
    return /(?:^|\b)(send|submit|发送|提交)(?:\b|$)/.test(hint) && !/(cancel|stop|停止|取消)/.test(hint);
  });

  if (buttons.length > 0) {
    const laidOut = buttons.filter(hasVisibleRect);
    const target = laidOut.length > 0 ? laidOut[laidOut.length - 1] : buttons[buttons.length - 1];
    target?.click();
    return true;
  }

  inputEl.focus();
  const evInit: KeyboardEventInit = {
    key: 'Enter',
    code: 'Enter',
    bubbles: true,
    cancelable: true,
  };
  inputEl.dispatchEvent(new KeyboardEvent('keydown', evInit));
  inputEl.dispatchEvent(new KeyboardEvent('keypress', evInit));
  inputEl.dispatchEvent(new KeyboardEvent('keyup', evInit));
  return true;
}

function scheduleAutoSubmit(inputEl: HTMLElement): void {
  const fire = () => {
    setTimeout(() => {
      triggerChatComposerSubmit(inputEl);
    }, 60);
  };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(fire);
  else fire();
}

/**
 * Insert text directly into DSH's chat composer.
 * Handles both native `<textarea>`/`<input>` (via React 18 native value setter
 * + `_valueTracker` sync) and `contenteditable` / Lexical editors.
 */
export function insertTextIntoChatComposer(text: string, opts: InsertComposerOptions = {}): boolean {
  if (typeof document === 'undefined' || !text) return false;
  const inputEl = findChatComposerInput();
  if (!inputEl) return false;

  const replace = opts.replace === true;
  const autoSubmit = opts.autoSubmit === true;
  inputEl.focus();

  if (inputEl instanceof HTMLTextAreaElement || inputEl instanceof HTMLInputElement) {
    const proto = inputEl instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    const prevVal = inputEl.value ?? '';
    let nextVal = text;
    if (!replace && prevVal !== '') {
      const start = inputEl.selectionStart ?? prevVal.length;
      const end = inputEl.selectionEnd ?? prevVal.length;
      nextVal = prevVal.slice(0, start) + text + prevVal.slice(end);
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
    if (autoSubmit) scheduleAutoSubmit(inputEl);
    return true;
  }

  // Lexical / ContentEditable branch
  try {
    const sel = typeof window !== 'undefined' ? window.getSelection?.() : null;
    if (sel && typeof document.createRange === 'function') {
      const range = document.createRange();
      range.selectNodeContents(inputEl);
      if (!replace) range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    if (typeof document.execCommand === 'function' && document.execCommand('insertText', false, text)) {
      if (autoSubmit) scheduleAutoSubmit(inputEl);
      return true;
    }
  } catch {
    // fall through to direct textContent fallback
  }

  const existing = inputEl.textContent?.trim() ?? '';
  inputEl.textContent = replace || !existing ? text : `${existing}\n${text}`;
  if (typeof InputEvent === 'function') {
    inputEl.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
  } else {
    inputEl.dispatchEvent(new Event('input', { bubbles: true }));
  }
  if (autoSubmit) scheduleAutoSubmit(inputEl);
  return true;
}
