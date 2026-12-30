// DOM scanner that turns rendered image/media alt-text and file links into previews and native file handlers.
import { observeBodyMutations } from '../dom-observer.ts';
import { isInteractionLocked, onScrollSettle } from '../scroll-guard.ts';
import { translateOr } from '../i18n-bridge.ts';
import { buildMediaUrl, getOrigin, isImageFile, isVideoFile, isAudioFile, isLocalFilePath, isRemoteUrl, openInSystem, setDesktopFileOpener, shouldUseBuiltInMediaOnly, isMediaLinkEnhancementEnabled } from './media.ts';
import { enhanceAudioLink } from './audio.ts';
import { openLightbox, setLightboxSidebarOpener, showToast } from './lightbox.ts';
import { hasRelevantMutation } from './mutation-filter.ts';
import {
  normalizeLocalPath,
  openNativeContextMenu,
  openViaNativeDesktopFiles,
  parseLocalFileTarget,
  readClientService,
  replaceGlobeWithNativeFileIcon,
  resolveActiveSessionId,
  resolveSessionDirectory,
} from './native-bridge.ts';
import { injectStyles } from './styles.ts';
import { localImageMatches, pickLocalImage } from './alt-span-match.ts';

export { normalizeLocalPath };

/**
 * Cached client context. `installImageEnhancer` receives it from `apply(ctx)` so
 * the click handler — which runs long after apply returned — can still reach
 * `ctx.get('sidebarRight')`, `contextMenus`, and `remote.desktopFiles`.
 */
let clientContext: unknown = null

export function setClientContext(ctx: unknown): void {
  clientContext = ctx
  if (ctx === null || ctx === undefined) {
    setLightboxSidebarOpener(null, null)
    setDesktopFileOpener(null)
  } else {
    setLightboxSidebarOpener(openInRightSidebar, () => clientContext !== null && canPreviewFiles(clientContext))
    setDesktopFileOpener((rawPath, reveal) => openViaNativeDesktopFiles(clientContext, rawPath, reveal))
  }
}

/** The tab type that previews a session file in the right Sidebar (documentpreview's fallback). */
const DOCUMENT_PREVIEW_TAB = '@deepseek-ai/dsh-client-ui-sidebar-documentpreview'

interface SidebarRightLike {
  mounted?: { getSnapshot?: () => unknown }
  openResource?: (address: string, options?: Record<string, unknown>) => void
}

/** A Sidebar we proved callable in {@link sidebarRightOf}. */
type OpenableSidebar = SidebarRightLike & { openResource: NonNullable<SidebarRightLike['openResource']> }

function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/%3A/gi, ':')
}

/** `dsh-resource://file/session/<sessionId>/<path>`, mirroring DSH's `sessionFileAddress`. */
function sessionFileAddress(sessionId: string, filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
  return `dsh-resource://file/session/${encodeSegment(sessionId)}/${normalized.split('/').map(encodeSegment).join('/')}`
}

function sidebarRightOf(ctx: unknown): OpenableSidebar | undefined {
  const sidebarRight = readClientService<SidebarRightLike>(ctx, 'sidebarRight')
  return typeof sidebarRight?.openResource === 'function' ? (sidebarRight as OpenableSidebar) : undefined
}

/**
 * Whether a tab type can follow a session file address. Web/headless profiles
 * omit `ui-sidebar-documentpreview`; opening there would silently do nothing, so
 * the caller must fall back to the OS opener instead of reporting success.
 */
export function canPreviewFiles(ctx: unknown): boolean {
  const tabs = readClientService<{
    entries?: () => readonly { id?: string }[]
    get?: (kind: string) => { id?: string } | undefined
  }>(ctx, 'sidebarRightTabs')
  const registered = tabs?.entries?.()
  if (Array.isArray(registered) && registered.some((entry) => entry?.id === DOCUMENT_PREVIEW_TAB)) return true
  return tabs?.get?.('text')?.id === DOCUMENT_PREVIEW_TAB
}

/**
 * Open a local file in DSH's native right Sidebar (the `ui-sidebar-documentpreview`
 * tab), matching DSH's `fileAddressFor` / `resolveWorkspacePath`.
 *
 * DSH's `workspaceFiles` host RPC (`assertAbsolutePath`) requires an absolute
 * path inside `dsh-resource://file/session/<sessionId>/<path>`: absolute paths
 * keep their full spelling, and relative paths are resolved against the Session
 * working directory (`cwd`).
 * Returns `false` when no Sidebar can take it, so callers can fall back.
 */
export function openInRightSidebar(rawPath: string): boolean {
  if (clientContext === null) return false
  const sidebarRight = sidebarRightOf(clientContext)
  if (sidebarRight === undefined) return false
  if (!canPreviewFiles(clientContext)) return false

  const sessionId = resolveActiveSessionId(clientContext)
  if (sessionId === '') return false

  const parsed = parseLocalFileTarget(rawPath)
  if (parsed.path === '') return false

  const isAbsolute = /^[A-Za-z]:\//.test(parsed.path) || parsed.path.startsWith('/')
  const cwd = isAbsolute ? '' : resolveSessionDirectory(clientContext, sessionId)
  const addressPath = isAbsolute || cwd === ''
    ? parsed.path
    : `${cwd}/${parsed.path.replace(/^(?:\.?\/)+/, '')}`

  try {
    sidebarRight.openResource(
      sessionFileAddress(sessionId, addressPath),
      parsed.line === undefined ? undefined : { params: { line: parsed.line } },
    )
    return true
  } catch {
    return false
  }
}

/** Get React props of a DOM element */
function getReactProps(el: HTMLElement): Record<string, unknown> | null {
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps'));
  if (!key) return null;
  return (el as unknown as Record<string, unknown>)[key] as Record<string, unknown> | null;
}

function rewriteMediaOrigins(origin: string): void {
  if (!origin || origin.includes('127.0.0.1') || origin.includes('localhost')) return;
  const images = document.querySelectorAll<HTMLImageElement>(
    'img[src*="/plugins/agy-link/media"]:not([data-agy-origin-rewritten])',
  );
  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    if (!img) continue;
    if (img.src.includes('127.0.0.1')) {
      const u = new URL(img.src);
      img.src = `${origin}${u.pathname}${u.search}`;
    }
    img.dataset.agyOriginRewritten = 'true';
  }
}

/**
 * PR #110 stamps non-matching alt spans as "scanned" so later passes can exit
 * early. Streaming markdown grows while tokens arrive, so a span skipped once
 * must be re-evaluated when its container's markdown text changes. Track a
 * short fingerprint on the container (never the whole text) and clear the
 * stamps only for containers whose text actually changed — the fast path stays
 * a single cheap attribute query.
 */
const ALT_MD_ATTR = 'data-agy-alt-md';

function markdownTextOf(container: HTMLElement): string {
  const props = getReactProps(container);
  return typeof props?.text === 'string' ? props.text : '';
}

function altFingerprint(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return `${text.length}:${h}`;
}

function refreshChangedAltContainers(): void {
  const tracked = document.querySelectorAll<HTMLElement>(`[${ALT_MD_ATTR}]`);
  for (let i = 0; i < tracked.length; i++) {
    const container = tracked[i];
    if (!container) continue;
    const unenhanced = container.querySelector(
      'span[class*="imageAlt"]:not([data-agy-enhanced="true"]), span[class*="_imageAlt_"]:not([data-agy-enhanced="true"])',
    );
    if (!unenhanced) {
      container.removeAttribute(ALT_MD_ATTR);
      continue;
    }
    const next = altFingerprint(markdownTextOf(container));
    if (container.getAttribute(ALT_MD_ATTR) === next) continue;
    container.setAttribute(ALT_MD_ATTR, next);
    const spans = container.querySelectorAll<HTMLElement>('span[class*="imageAlt"], span[class*="_imageAlt_"]');
    for (let j = 0; j < spans.length; j++) {
      const span = spans[j];
      if (span && span.dataset.agyEnhanced !== 'true') delete span.dataset.agyAltScanned;
    }
  }
}

function enhanceAltSpans(): void {
  refreshChangedAltContainers();
  const unenhancedSpans = document.querySelectorAll<HTMLElement>(
    'span[class*="imageAlt"]:not([data-agy-alt-scanned]):not([data-agy-enhanced]), span[class*="_imageAlt_"]:not([data-agy-alt-scanned]):not([data-agy-enhanced])',
  );
  if (unenhancedSpans.length === 0) return;

  const seenContainers = new Set<HTMLElement>();
  for (let i = 0; i < unenhancedSpans.length; i++) {
    const span = unenhancedSpans[i];
    if (!span) continue;
    const container = span.closest<HTMLElement>(
      'div[class*="_markdown_"], div[class$="_markdown"], div[class*="_markdown "], [data-markdown-variant]',
    );
    if (container) {
      seenContainers.add(container);
    } else {
      span.dataset.agyAltScanned = 'true';
    }
  }

  for (const container of seenContainers) {
    const allSpans = container.querySelectorAll<HTMLElement>('span[class*="imageAlt"], span[class*="_imageAlt_"]');
    if (allSpans.length === 0) continue;

    const mdText = markdownTextOf(container);
    container.setAttribute(ALT_MD_ATTR, altFingerprint(mdText));
    if (!mdText) continue;

    const imgMatches = localImageMatches(mdText);
    if (imgMatches.length === 0) {
      for (let j = 0; j < allSpans.length; j++) {
        const span = allSpans[j];
        if (span) span.dataset.agyAltScanned = 'true';
      }
      continue;
    }

    for (let j = 0; j < allSpans.length; j++) {
      const span = allSpans[j];
      if (!span || span.dataset.agyEnhanced === 'true') continue;
      span.dataset.agyAltScanned = 'true';

      const rawAltText = (span.textContent ?? '').trim();
      const match = pickLocalImage(imgMatches, rawAltText, j);
      if (!match) continue;
      const altText = match.alt.trim() || rawAltText;

      span.dataset.agyEnhanced = 'true';
      const target = normalizeLocalPath(match.target);
      const mediaUrl = buildMediaUrl(target);

      const card = document.createElement('div');
      card.className = 'agy-image-card';

      const thumbWrap = document.createElement('div');
      thumbWrap.className = 'agy-image-thumb-wrap';
      thumbWrap.title = translateOr('image.zoomHint', '{alt} (click to preview in sidebar)', { alt: altText || 'Image' });

      const img = document.createElement('img');
      img.className = 'agy-image-thumb';
      img.src = mediaUrl;
      img.alt = altText || 'Preview';
      img.loading = 'lazy';

      img.onerror = () => {
        card.style.display = 'none';
        span.style.display = '';
      };

      thumbWrap.appendChild(img);
      card.appendChild(thumbWrap);

      if (altText) {
        const caption = document.createElement('div');
        caption.className = 'agy-image-caption';
        caption.textContent = altText;
        card.appendChild(caption);
      }

      thumbWrap.onclick = (e) => {
        e.stopPropagation();
        openMediaInSidebarOrFallback(target, altText || 'Image Preview', { fallbackToLightbox: true });
      };

      span.style.display = 'none';
      span.parentNode?.insertBefore(card, span);
    }
    const stillUnenhanced = container.querySelector(
      'span[class*="imageAlt"]:not([data-agy-enhanced="true"]), span[class*="_imageAlt_"]:not([data-agy-enhanced="true"])',
    );
    if (!stillUnenhanced) container.removeAttribute(ALT_MD_ATTR);
  }
}

/**
 * Unified local media & file opener: always prefer DSH's native right sidebar.
 * Only when no sidebar is available (headless / detached) does it fall back to
 * the lightbox (for images/videos when opted in) or OS opener (when allowed).
 */
export function openMediaInSidebarOrFallback(
  pathToUse: string,
  title = 'Preview',
  opts?: { fallbackToLightbox?: boolean },
): void {
  if (!isRemoteUrl(pathToUse) && openInRightSidebar(pathToUse)) {
    return;
  }
  if (opts?.fallbackToLightbox === true) {
    openLightbox(buildMediaUrl(pathToUse), title, pathToUse);
    return;
  }
  if (shouldUseBuiltInMediaOnly()) {
    showToast(translateOr('file.remoteOpenBlocked', 'Host OS app launch is disabled in remote / built-in preview mode'));
    return;
  }
  const fileName = pathToUse.split(/[/\\]/).pop() || pathToUse;
  openInSystem(pathToUse, false).then((res) => {
    showToast(res.ok
      ? translateOr('file.openedInSystem', 'Opened in the system app: {name}', { name: fileName })
      : translateOr('file.openFailed', 'Could not open: {error}', { error: res.error || translateOr('file.notFound', 'file not found') }));
  });
}

function bindNativeFileContextMenu(link: HTMLAnchorElement, pathToUse: string): void {
  link.addEventListener('contextmenu', (e) => {
    if (!isMediaLinkEnhancementEnabled()) return;
    const sessionId = resolveActiveSessionId(clientContext);
    if (!sessionId) return;
    const target = parseLocalFileTarget(pathToUse);
    if (!target.path) return;
    const opened = openNativeContextMenu(
      clientContext,
      {
        kind: 'file',
        value: {
          sessionId,
          path: target.path,
          ...(target.line !== undefined ? { line: target.line } : {}),
        },
      },
      { x: e.clientX, y: e.clientY },
    );
    if (opened) {
      e.preventDefault();
      e.stopPropagation();
    }
  });
}

function resolveLinkPath(rawHref: string, resolvedHref: string): string {
  return rawHref.startsWith('file://')
    ? rawHref
    : (resolvedHref.startsWith('file://') ? resolvedHref : (rawHref || resolvedHref));
}

function enhanceMediaLink(
  link: HTMLAnchorElement,
  rawHref: string,
  resolvedHref: string,
  kind: 'image' | 'video' | 'file',
): void {
  if (kind === 'image') link.dataset.agyLinkEnhanced = 'true';
  else if (kind === 'video') link.dataset.agyVideoEnhanced = 'true';
  else link.dataset.agyFileEnhanced = 'true';

  const pathToUse = resolveLinkPath(rawHref, resolvedHref);
  const linkText = (link.textContent ?? (kind === 'video' ? 'Video' : 'Image')).trim();

  replaceGlobeWithNativeFileIcon(link, normalizeLocalPath(pathToUse));
  bindNativeFileContextMenu(link, pathToUse);

  link.addEventListener('click', (e) => {
    if (!isMediaLinkEnhancementEnabled()) return;
    e.preventDefault();
    e.stopPropagation();
    openMediaInSidebarOrFallback(
      pathToUse,
      linkText,
      kind === 'file' ? undefined : { fallbackToLightbox: true },
    );
  });
}

function enhanceLinks(): void {
  if (!isMediaLinkEnhancementEnabled()) return;
  const links = document.querySelectorAll<HTMLAnchorElement>(
    'a[href]:not([data-agy-link-scanned]):not([data-agy-link-enhanced]):not([data-agy-video-enhanced]):not([data-agy-audio-enhanced]):not([data-agy-file-enhanced])',
  );
  for (let i = 0; i < links.length; i++) {
    const link = links[i];
    if (!link) continue;
    link.dataset.agyLinkScanned = 'true';

    const rawHref = link.getAttribute('href') ?? '';
    const resolvedHref = link.href ?? '';
    if (rawHref.includes('/plugins/agy-link/embed') || resolvedHref.includes('/plugins/agy-link/embed')) continue;

    if (isImageFile(rawHref) || isImageFile(resolvedHref)) {
      enhanceMediaLink(link, rawHref, resolvedHref, 'image');
    } else if (isVideoFile(rawHref) || isVideoFile(resolvedHref)) {
      enhanceMediaLink(link, rawHref, resolvedHref, 'video');
    } else if (isAudioFile(rawHref) || isAudioFile(resolvedHref)) {
      enhanceAudioLink(link, rawHref, resolvedHref);
      bindNativeFileContextMenu(link, resolveLinkPath(rawHref, resolvedHref));
    } else if (rawHref.startsWith('file://') || resolvedHref.startsWith('file://') || isLocalFilePath(rawHref)) {
      enhanceMediaLink(link, rawHref, resolvedHref, 'file');
    }
  }
}

/**
 * Scan DOM for imageAlt spans and enhance them with live rendered images
 */
export function scanAndEnhanceImages(): void {
  if (typeof document === 'undefined') return;
  if (isInteractionLocked()) return;
  const origin = getOrigin();

  rewriteMediaOrigins(origin);
  enhanceAltSpans();
  enhanceLinks();
}

let imageEnhancerDispose: (() => void) | null = null;
let imageScanTimer: ReturnType<typeof setTimeout> | null = null;
let unbindImageSettle: (() => void) | null = null;
let delegatedClickListener: ((e: MouseEvent) => void) | null = null;
let delegatedContextMenuListener: ((e: MouseEvent) => void) | null = null;

function scheduleImageScan(delayMs = 100): void {
  if (isInteractionLocked()) return;
  if (imageScanTimer !== null) return;
  imageScanTimer = setTimeout(() => {
    imageScanTimer = null;
    if (isInteractionLocked()) return;
    scanAndEnhanceImages();
  }, delayMs);
}

function handleGlobalLinkClick(e: MouseEvent): void {
  if (!isMediaLinkEnhancementEnabled()) return;
  const target = e.target as HTMLElement | null;
  const a = target?.closest('a') as HTMLAnchorElement | null;
  if (!a) return;
  if (a.dataset.agyLinkEnhanced === 'true' || a.dataset.agyVideoEnhanced === 'true' || a.dataset.agyAudioEnhanced === 'true' || a.dataset.agyFileEnhanced === 'true') return;

  const rawHref = a.getAttribute('href') ?? '';
  const resolvedHref = a.href ?? '';
  if (rawHref.includes('/plugins/agy-link/embed') || resolvedHref.includes('/plugins/agy-link/embed')) return;
  if (rawHref.startsWith('file://') || resolvedHref.startsWith('file://') || isLocalFilePath(rawHref)) {
    const pathToUse = resolveLinkPath(rawHref, resolvedHref);
    if (/^https?:\/\//i.test(pathToUse) && !pathToUse.includes('/plugins/agy-link/')) return;

    e.preventDefault();
    e.stopPropagation();
    const isVisual = isImageFile(pathToUse) || isVideoFile(pathToUse);
    openMediaInSidebarOrFallback(
      pathToUse,
      (a.textContent ?? 'Preview').trim(),
      isVisual ? { fallbackToLightbox: true } : undefined,
    );
  }
}

function findLocalMediaImage(target: EventTarget | null): HTMLImageElement | null {
  const el = target as HTMLElement | null;
  if (!el) return null;
  if (el.tagName === 'IMG') {
    const img = el as HTMLImageElement;
    return img.src?.includes('/plugins/agy-link/media') ? img : null;
  }
  const wrap = el.closest?.('.agy-image-thumb-wrap, .agy-tv-img-preview-box');
  const img = wrap?.querySelector?.('img') as HTMLImageElement | null | undefined;
  return img && img.src?.includes('/plugins/agy-link/media') ? img : null;
}

function handleGlobalImageContextMenu(e: MouseEvent): void {
  if (!isMediaLinkEnhancementEnabled()) return;
  const img = findLocalMediaImage(e.target);
  if (!img) return;
  const sessionId = resolveActiveSessionId(clientContext);
  if (!sessionId) return;
  let rawPath = '';
  try {
    rawPath = new URL(img.src, 'http://localhost').searchParams.get('path') ?? '';
  } catch {
    return;
  }
  const filePath = normalizeLocalPath(rawPath);
  if (!filePath) return;
  const name = filePath.split('/').pop() || img.alt || 'image';
  const opened = openNativeContextMenu(
    clientContext,
    { kind: 'image', value: { sessionId, path: filePath, url: img.src, name } },
    { x: e.clientX, y: e.clientY },
  );
  if (opened) {
    e.preventDefault();
    e.stopPropagation();
  }
}

export function installImageEnhancer(ctx?: any): () => void {
  if (ctx) setClientContext(ctx);
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {};
  imageEnhancerDispose?.();
  injectStyles();

  const unbindBody = observeBodyMutations(
    (mutations) => {
      if (isInteractionLocked()) return;
      if (hasRelevantMutation(mutations)) {
        rewriteMediaOrigins(getOrigin());
        scheduleImageScan(100);
      }
    },
    () => scanAndEnhanceImages(),
  );

  unbindImageSettle = onScrollSettle(() => {
    scheduleImageScan(100);
  });

  delegatedClickListener = handleGlobalLinkClick;
  delegatedContextMenuListener = handleGlobalImageContextMenu;
  document.addEventListener('click', delegatedClickListener, true);
  document.addEventListener('contextmenu', delegatedContextMenuListener, true);

  const dispose = (): void => {
    unbindBody();
    if (unbindImageSettle !== null) {
      unbindImageSettle();
      unbindImageSettle = null;
    }
    if (imageScanTimer !== null) {
      clearTimeout(imageScanTimer);
      imageScanTimer = null;
    }
    if (delegatedClickListener !== null) {
      document.removeEventListener('click', delegatedClickListener, true);
      delegatedClickListener = null;
    }
    if (delegatedContextMenuListener !== null) {
      document.removeEventListener('contextmenu', delegatedContextMenuListener, true);
      delegatedContextMenuListener = null;
    }
    if (imageEnhancerDispose === dispose) imageEnhancerDispose = null;
  };
  imageEnhancerDispose = dispose;
  return dispose;
}
