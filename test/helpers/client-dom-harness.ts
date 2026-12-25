// Shared jsdom + React 18 act() harness for client DOM tests.
import "./client-render.ts";
import { React } from "./client-render.ts";
import { afterEach, beforeEach } from "node:test";
import { createRequire } from "node:module";
import { disposeScrollListener, setOverlaySuspended, setScrollActiveForTest } from "../../src/client/scroll-guard.ts";
import { disposeStatusPolling, publishStatusSnapshot } from "../../src/client/status.ts";
import { closeActiveLightbox } from '../../src/client/images/lightbox.ts';

const nodeRequire = createRequire(import.meta.url);
const { JSDOM } = nodeRequire("jsdom") as { JSDOM: new (html?: string, options?: Record<string, unknown>) => any };
const ReactDOMClient = nodeRequire("react-dom/client") as any;
const testUtils = nodeRequire("react-dom/test-utils") as any;

export const createElement = (React as { createElement: (type: unknown, props?: unknown) => unknown }).createElement;
const GLOBAL_KEYS = [
  "window", "document", "navigator", "MutationObserver",
  "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "HTMLAnchorElement", "HTMLImageElement",
  "Node", "Element", "Event", "InputEvent", "KeyboardEvent", "MouseEvent", "WheelEvent", "CustomEvent",
  "URL", "URLSearchParams", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

let dom: any;
let saved: Array<[string, PropertyDescriptor | undefined]> = [];
const clipboardWrites: string[] = [];
const disposers: Array<() => void> = [];
const trackedTimers = new Set<any>();
const origGlobalSetTimeout = globalThis.setTimeout;
const origGlobalClearTimeout = globalThis.clearTimeout;

export function getClipboardWrites(): string[] { return clipboardWrites; }

export function setGlobal(key: string, value: unknown): void {
  saved.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}

export function installDom(options: { url?: string; readyState?: string; html?: string } = {}): any {
  saved = [];
  clipboardWrites.length = 0;
  dom = new JSDOM(
    options.html ?? "<!doctype html><html lang=\"zh\"><body></body></html>",
    { pretendToBeVisual: true, url: options.url ?? "http://example.com/" },
  );
  const w = dom.window;
  globalThis.setTimeout = ((cb: any, ms?: number, ...args: any[]) => {
    const id = origGlobalSetTimeout((...cbArgs: any[]) => { trackedTimers.delete(id); cb(...cbArgs); }, ms, ...args);
    trackedTimers.add(id);
    return id;
  }) as typeof globalThis.setTimeout;
  globalThis.clearTimeout = ((id: any) => { trackedTimers.delete(id); origGlobalClearTimeout(id); }) as typeof globalThis.clearTimeout;
  w.setTimeout = globalThis.setTimeout;
  w.clearTimeout = globalThis.clearTimeout;
  for (const key of GLOBAL_KEYS) {
    if (key !== "window" && key !== "document" && key !== "navigator" && key !== "requestAnimationFrame" && key !== "cancelAnimationFrame") {
      setGlobal(key, (w as any)[key]);
    }
  }
  setGlobal("window", w);
  setGlobal("document", w.document);
  setGlobal("navigator", w.navigator);
  setGlobal("requestAnimationFrame", (cb: (t: number) => void) => w.requestAnimationFrame(cb));
  setGlobal("cancelAnimationFrame", (id: number) => w.cancelAnimationFrame(id));
  setGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.defineProperty(w.navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text: string) => { clipboardWrites.push(text); } },
  });
  if (options.readyState !== undefined) {
    Object.defineProperty(w.document, "readyState", { configurable: true, value: options.readyState });
  }
  return w;
}

export function restoreDom(): void {
  for (const dispose of disposers.splice(0)) { try { dispose(); } catch { /* torn down */ } }
  for (const id of trackedTimers) { try { origGlobalClearTimeout(id); } catch { /* ignore */ } }
  trackedTimers.clear();
  globalThis.setTimeout = origGlobalSetTimeout;
  globalThis.clearTimeout = origGlobalClearTimeout;
  try { disposeScrollListener(); } catch { /* window gone */ }
  for (const [key, descriptor] of saved.reverse()) {
    if (descriptor !== undefined) Object.defineProperty(globalThis, key, descriptor);
    else delete (globalThis as unknown as Record<string, unknown>)[key];
  }
  saved = [];
  if (dom !== undefined) { try { dom.window.close(); } catch { /* ignore */ } dom = undefined; }
}

export function registerDomHooks(): void {
  beforeEach(() => {
    closeActiveLightbox();
    setScrollActiveForTest(false);
    setOverlaySuspended(false);
    installDom();
    publishStatusSnapshot({ showHeaderBadge: true, showTranslateAction: true });
  });
  afterEach(() => { closeActiveLightbox(); disposeStatusPolling(); restoreDom(); });
}

export function track(dispose: () => void): void { disposers.push(dispose); }
export const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
export async function waitFor(predicate: () => unknown, timeoutMs = 1500, stepMs = 20): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await wait(stepMs);
  }
  return Boolean(predicate());
}
export async function act(fn: () => void | Promise<void>): Promise<void> { await testUtils.act(async () => { await fn(); }); }
export async function mount(element: unknown): Promise<{ container: HTMLElement; root: any }> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = ReactDOMClient.createRoot(container);
  await act(() => { root.render(element); });
  return { container, root };
}

export function markdownWithImageSpan(md: string, altText: string): HTMLElement {
  const container = document.createElement("div");
  container.className = "_markdown_abc";
  (container as unknown as Record<string, unknown>).__reactProps$test = { text: md };
  const span = document.createElement("span");
  span.className = "imageAlt_abc";
  span.textContent = altText;
  container.appendChild(span);
  document.body.appendChild(container);
  return container;
}
