// CSS rules and style-sheet injection for the `/atw` BtwDock card.
import { win } from './api.ts'

export const BTW_STYLE_ID = 'dsh-agy-link-btw-css-v1'

const BTW_CSS = `
.agy-btw-dock {
  box-sizing: border-box;
  width: calc(
    100% -
    var(--dsh-composer-side-clearance, 0px) -
    var(--dsh-composer-side-clearance, 0px) -
    var(--dsh-composer-dock-inset, 0px) -
    var(--dsh-composer-dock-inset, 0px) -
    var(--dsh-composer-dock-inset, 0px) -
    var(--dsh-composer-dock-inset, 0px)
  );
  max-width: calc(var(--dsh-composer-card-max-width, 760px) - 4 * var(--dsh-composer-dock-inset, 0px));
  margin: 0 auto 6px auto;
}
.agy-btw-card {
  position: relative;
  isolation: isolate;
  box-sizing: border-box;
  border: 0.5px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, .24));
  border-radius: var(--dsw-radius-md, 12px);
  box-shadow: var(--dsw-elevation-panel, 0 8px 24px rgba(0, 0, 0, .12));
  background: var(--dsw-specific-menu, var(--dsw-alias-markdown-code-block, #f7f8fa));
  backdrop-filter: var(--dsw-menu-backdrop-filter, blur(12px));
  overflow: hidden;
  font-size: 13px;
  color: var(--dsw-alias-label-primary, #1a1c21);
}
body[data-ds-dark-theme] .agy-btw-card,
body.dark .agy-btw-card,
[data-theme="dark"] .agy-btw-card {
  background: var(--dsw-specific-menu, var(--dsw-alias-markdown-code-block, #1f2229));
  border-color: var(--dsw-alias-border-l1, rgba(255, 255, 255, .12));
  color: var(--dsw-alias-label-primary, #eceef2);
}
.agy-btw-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  min-height: 34px;
  padding: 4px 8px 4px 12px;
  background: var(--dsw-alias-markdown-code-block-banner, rgba(127, 127, 127, .05));
  border-bottom: 0.5px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, .2));
}
.agy-btw-card[data-collapsed="true"] .agy-btw-head { border-bottom: 0; }
.agy-btw-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: none;
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary, #4a4c55);
}
.agy-btw-mark {
  display: block;
  width: 13px;
  height: 13px;
  color: var(--dsw-alias-state-business-primary, #4176e6);
}
.agy-btw-question {
  flex: 1 1 80px;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12.5px;
  color: var(--dsw-alias-label-primary-dimmed, var(--dsw-alias-label-secondary, #5c606b));
}
.agy-btw-status {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary, #8a8f98);
  white-space: nowrap;
}
.agy-btw-status[data-running="true"] {
  color: var(--dsw-alias-state-business-primary, #4176e6);
}
.agy-btw-actions {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 2px;
  flex: 0 1 auto;
  max-width: 100%;
  margin-left: auto;
}
@media (max-width: 560px) {
  .agy-btw-head {
    gap: 4px 6px;
    padding: 4px 8px;
  }
  .agy-btw-question {
    flex: 1 1 auto;
  }
}
.agy-btw-pager {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary, #8a8f98);
  margin-right: 2px;
}
.agy-btw-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  margin: 0;
  padding: 2px 6px;
  border: 0;
  border-radius: var(--dsw-radius-xs, 4px);
  background: transparent;
  color: var(--dsw-alias-label-tertiary, #8a8f98);
  font: inherit;
  font-size: 11.5px;
  line-height: 18px;
  cursor: pointer;
}
.agy-btw-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, .12));
  color: var(--dsw-alias-label-primary, #1a1c21);
}
.agy-btw-btn:disabled { opacity: .4; cursor: default; }
.agy-btw-btn[data-active="true"] {
  color: var(--dsw-alias-state-business-primary, #4176e6);
}
.agy-btw-btn-danger:hover:not(:disabled) {
  color: var(--dsw-alias-state-error-primary, #ef4444);
}
.agy-btw-tools {
  padding: 3px 0;
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary, #8a8f98);
}
.agy-btw-tools-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}
.agy-btw-tools-toggle:hover { color: var(--dsw-alias-label-primary, inherit); }
.agy-btw-tools-list {
  margin: 4px 0 0 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.agy-btw-tool-row {
  display: flex;
  align-items: center;
  gap: 6px;
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 11px;
}
.agy-btw-tool-state[data-state="running"] { color: var(--dsw-alias-state-business-primary, #4176e6); }
.agy-btw-tool-state[data-state="done"] { color: var(--dsw-alias-state-success-primary, #22c55e); }
.agy-btw-tool-state[data-state="error"] { color: var(--dsw-alias-state-error-primary, #ef4444); }
.agy-btw-body {
  max-height: min(44vh, 380px);
  overflow-y: auto;
  padding: 10px 14px;
  font-size: var(--dsw-font-markdown-base-font-size, 13.5px);
  line-height: var(--dsw-font-markdown-base-line-height, 22px);
  overflow-wrap: break-word;
}
.agy-btw-turns {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.agy-btw-turn {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.agy-btw-turn + .agy-btw-turn {
  padding-top: 10px;
  border-top: 0.5px dashed var(--dsw-alias-border-l1, rgba(127, 127, 127, .18));
}
.agy-btw-user-row {
  display: flex;
  justify-content: flex-end;
}
.agy-btw-user-bubble {
  max-width: 86%;
  padding: 6px 10px;
  border-radius: var(--dsw-radius-md, 10px);
  border: 0.5px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, .22));
  background: var(--dsw-alias-markdown-code-block-banner, rgba(127, 127, 127, .09));
  font-size: 12.5px;
  line-height: 18px;
  white-space: pre-wrap;
  word-break: break-word;
}
.agy-btw-body p { margin: 0 0 8px 0; }
.agy-btw-body p:last-child { margin-bottom: 0; }
.agy-btw-body ul, .agy-btw-body ol { margin: 0 0 8px 0; padding-left: 20px; }
.agy-btw-body pre {
  margin: 0 0 8px 0;
  padding: 8px 10px;
  overflow-x: auto;
  border: 0.5px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, .2));
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-markdown-code-block-banner, rgba(127, 127, 127, .06));
}
.agy-btw-body code {
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: .9em;
  padding: 1px 4px;
  border-radius: var(--dsw-radius-xs, 4px);
  background: var(--dsw-alias-markdown-inline-code, rgba(127, 127, 127, .14));
}
.agy-btw-body pre code { background: transparent; padding: 0; }
.agy-btw-empty, .agy-btw-thinking {
  font-size: 12.5px;
  color: var(--dsw-alias-label-tertiary, #8a8f98);
}
.agy-btw-error {
  margin-top: 4px;
  font-size: 12px;
  color: var(--dsw-alias-state-error-primary, #ef4444);
}
.agy-btw-followup {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  border-top: 0.5px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, .18));
  background: var(--dsw-alias-markdown-code-block-banner, rgba(127, 127, 127, .03));
}
.agy-btw-input {
  flex: 1 1 auto;
  min-width: 0;
  height: 26px;
  padding: 0 8px;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, .26));
  border-radius: var(--dsw-radius-sm, 6px);
  background: var(--dsw-specific-input-major, transparent);
  color: inherit;
  font: inherit;
  font-size: 12.5px;
  outline: none;
}
.agy-btw-input:focus {
  border-color: var(--dsw-alias-state-business-primary, #4176e6);
}
.agy-btw-send {
  height: 26px;
  padding: 0 10px;
  border: 0;
  border-radius: var(--dsw-radius-sm, 6px);
  background: var(--dsw-alias-button-info-fill, #3964fe);
  color: var(--dsw-alias-label-on-color, #fff);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
.agy-btw-send:disabled { opacity: .45; cursor: default; }
`

export function injectBtwStyles(): void {
  try {
    const doc = win.document as {
      getElementById?: (id: string) => { textContent?: string } | null
      createElement?: (tag: string) => { id: string; textContent: string }
      head?: { appendChild(node: unknown): void } | null
      documentElement?: { appendChild(node: unknown): void } | null
    } | null | undefined
    if (!doc || typeof doc.getElementById !== 'function' || typeof doc.createElement !== 'function') return
    const existing = doc.getElementById(BTW_STYLE_ID)
    if (existing !== null && existing !== undefined) {
      if (existing.textContent !== BTW_CSS) existing.textContent = BTW_CSS
      return
    }
    const el = doc.createElement('style')
    el.id = BTW_STYLE_ID
    el.textContent = BTW_CSS
    ;(doc.head ?? doc.documentElement)?.appendChild(el)
  } catch {
    // SSR / minimal test environments skip style injection
  }
}
