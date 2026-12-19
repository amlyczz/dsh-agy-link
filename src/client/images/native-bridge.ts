// Leaf bridge to DSH native client services (sessions, contextMenus, desktopFiles, LinkIcon glyphs).
// Kept React-free and independent of sibling image modules to avoid circular imports.

export interface NativeOpenResult {
  ok: boolean;
  path?: string;
  error?: string;
}

/** Resolve one Cordis service without an injection declaration. */
export function readClientService<T>(ctx: unknown, name: string): T | undefined {
  const c = ctx as { get?: (key: string) => unknown } & Record<string, unknown> | null | undefined;
  if (!c) return undefined;
  const readDirect = (): T | undefined => {
    try {
      const direct = c[name];
      return direct === undefined || direct === null ? undefined : (direct as T);
    } catch {
      return undefined;
    }
  };
  try {
    const fromGet = c.get?.(name);
    if (fromGet !== undefined && fromGet !== null) return fromGet as T;
  } catch {
    return readDirect();
  }
  return readDirect();
}

function decodePercent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * `file:///C:/x` | `file://C:/x` | `C:\x` → `C:/x`, dropping a `#L12` / `?v=1` suffix.
 *
 * Percent-decoding happens AFTER the `?#` split (so `%3F` in a name is not
 * mistaken for a query) and before separator normalization (issue #141, #369).
 */
export function normalizeLocalPath(raw: string): string {
  let p = raw.trim();
  if (/^file:\/\//i.test(p)) p = p.replace(/^file:\/\/(?:localhost)?/i, '');
  p = p.replace(/^\/+([A-Za-z]:)/, '$1');
  const [pathPart] = p.split(/[?#]/);
  return decodePercent(pathPart ?? '').replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
}

/** Extract a 1-based line number from `#L12` / `#L12-L20` or trailing `:12` / `:12:4` / `:12-20`. */
export function parseLocalFileTarget(raw: string): { path: string; line?: number } {
  const trimmed = raw.trim();
  const hashLine = /#L(\d+)(?:-L\d+)?/i.exec(trimmed);
  let target = normalizeLocalPath(trimmed);
  if (hashLine !== null) {
    const line = Number(hashLine[1]);
    return Number.isSafeInteger(line) && line >= 1 ? { path: target, line } : { path: target };
  }
  const colonLine = /^(.+):(\d+)(?::\d+|-\d+)?$/.exec(target);
  if (colonLine !== null && colonLine[1] !== undefined) {
    const line = Number(colonLine[2]);
    if (Number.isSafeInteger(line) && line >= 1) {
      target = colonLine[1];
      return { path: target, line };
    }
  }
  return { path: target };
}

/** Resolve the Session working directory matching DSH's `selectSessionDirectory`. */
export function resolveSessionDirectory(ctx: unknown, sessionId: string): string {
  if (!sessionId) return '';
  const sessions = readClientService<{
    list?: {
      getSnapshot?: () => {
        projectionsBySession?: Record<string, { values?: Record<string, unknown> }>;
        byId?: Record<string, { cwd?: unknown; projectionValues?: Record<string, unknown> }>;
      };
    };
  }>(ctx, 'sessions');
  const snap = sessions?.list?.getSnapshot?.();
  if (!snap) return '';
  const proj = snap.projectionsBySession?.[sessionId]?.values?.workingDirectory;
  const cached = snap.byId?.[sessionId]?.projectionValues?.workingDirectory;
  const cwd = snap.byId?.[sessionId]?.cwd;
  const chosen = typeof proj === 'string' && proj !== ''
    ? proj
    : typeof cached === 'string' && cached !== ''
      ? cached
      : typeof cwd === 'string'
        ? cwd
        : '';
  return chosen.replace(/\\/g, '/').replace(/\/+$/, '');
}

/** The active Session id: mounted sidebar -> current uiSession -> sole session in list. */
export function resolveActiveSessionId(ctx: unknown): string {
  const sidebarRight = readClientService<{ mounted?: { getSnapshot?: () => unknown } }>(ctx, 'sidebarRight');
  const mounted = sidebarRight?.mounted?.getSnapshot?.();
  if (typeof mounted === 'string' && mounted !== '') return mounted;

  const uiSession = readClientService<{ current?: { value?: Record<string, unknown> } }>(ctx, 'uiSession');
  const value = uiSession?.current?.value;
  if (value !== undefined && value !== null) {
    for (const key of ['key', 'sessionId', 'id']) {
      const id = value[key];
      if (typeof id === 'string' && id !== '') return id;
    }
  }

  const sessions = readClientService<{ list?: { getSnapshot?: () => { byId?: Record<string, unknown> } } }>(
    ctx,
    'sessions',
  );
  const byId = sessions?.list?.getSnapshot?.()?.byId;
  if (byId !== undefined && byId !== null) {
    const ids = Object.keys(byId);
    if (ids.length === 1 && ids[0] !== undefined) return ids[0];
  }
  return '';
}

/** Open DSH's shared native context menu at viewport point `{ x, y }`. */
export function openNativeContextMenu(
  ctx: unknown,
  target: Record<string, unknown>,
  point: { x: number; y: number },
): boolean {
  const menus = readClientService<{ open?: (t: Record<string, unknown>, p: { x: number; y: number }) => void }>(
    ctx,
    'contextMenus',
  );
  if (typeof menus?.open !== 'function') return false;
  try {
    menus.open(target, point);
    return true;
  } catch {
    return false;
  }
}

/** Delegate open/reveal to DSH's native `remote.desktopFiles.open`, or return `null` when unavailable. */
export async function openViaNativeDesktopFiles(
  ctx: unknown,
  rawPath: string,
  reveal: boolean,
): Promise<NativeOpenResult | null> {
  const remote = readClientService<{
    desktopFiles?: {
      open?: (req: Record<string, unknown>) => Promise<{ ok?: boolean }>;
    };
  }>(ctx, 'remote');
  if (typeof remote?.desktopFiles?.open !== 'function') return null;
  const normalized = normalizeLocalPath(rawPath);
  if (!normalized) return null;
  try {
    const req = reveal ? { path: normalized, action: 'reveal' } : { path: normalized };
    const result = await remote.desktopFiles.open(req);
    return {
      ok: result?.ok === true,
      path: normalized,
      ...(result?.ok === true ? {} : { error: 'desktopFiles.open failed' }),
    };
  } catch (err) {
    return { ok: false, path: normalized, error: String(err) };
  }
}

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|svg|bmp|ico|avif|tiff?|heic|heif)$/i;
const CODE_EXT_RE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|c|cpp|h|hpp|cs|rb|php|sh|bash|zsh|ps1|json|yaml|yml|toml|xml|html|htm|css|scss|sql|gd|vue|svelte)$/i;
const DOC_EXT_RE = /\.(pdf|docx?|xlsx?|csv|tsv|pptx?)$/i;

type NativeLinkGlyphKind = 'image' | 'code' | 'document' | 'other';

function classifyNativeGlyphKind(filePath: string): NativeLinkGlyphKind {
  const clean = filePath.split(/[?#]/)[0] ?? '';
  if (IMAGE_EXT_RE.test(clean)) return 'image';
  if (CODE_EXT_RE.test(clean)) return 'code';
  if (DOC_EXT_RE.test(clean)) return 'document';
  return 'other';
}

// Exact 16x16 stroke paths mirroring DSH primitives LinkIconArtwork glyphs.
const NATIVE_GLYPH_PATHS: Record<NativeLinkGlyphKind, readonly string[]> = {
  image: [
    'M12.4326 2.38086H3.56763C2.46306 2.38086 1.56763 3.27629 1.56763 4.38086V11.6192C1.56763 12.7237 2.46306 13.6192 3.56763 13.6192H12.4326C13.5372 13.6192 14.4326 12.7237 14.4326 11.6192V4.38086C14.4326 3.27629 13.5372 2.38086 12.4326 2.38086Z',
    'M10.536 7.03286C11.1948 7.03286 11.7288 6.49884 11.7288 5.8401C11.7288 5.18136 11.1948 4.64734 10.536 4.64734C9.87728 4.64734 9.34326 5.18136 9.34326 5.8401C9.34326 6.49884 9.87728 7.03286 10.536 7.03286Z',
    'M1.5979 9.28409L4.17738 7.37514C4.57462 7.08117 5.12701 7.12145 5.47741 7.46992L8.3322 10.309C8.6572 10.6323 9.1605 10.6931 9.5532 10.4566L10.8859 9.65399C11.2531 9.43289 11.7205 9.47039 12.0477 9.74729L14.2823 11.6379',
  ],
  code: [
    'M4.67398 4.25061L1.36094 7.86484C1.29085 7.9413 1.29085 8.05866 1.36094 8.13513L4.67398 11.7494',
    'M11.3262 4.25061L14.6392 7.86484C14.7093 7.9413 14.7093 8.05866 14.6392 8.13513L11.3262 11.7494',
    'M9.56222 3.62573L6.43774 12.3743',
  ],
  document: [
    'M3.51919 14.5069H12.4807C13.0679 14.5069 13.5438 14.031 13.5438 13.4438V5.97499C13.5438 5.68818 13.428 5.41352 13.2226 5.21341L9.71251 1.79459C9.51402 1.60124 9.24781 1.49304 8.97075 1.49304H3.51919C2.93204 1.49304 2.45605 1.96902 2.45605 2.55618V13.4438C2.45605 14.031 2.93203 14.5069 3.51919 14.5069Z',
    'M8.90454 1.6095V4.87091C8.90454 5.45806 9.38051 5.93405 9.96768 5.93405H13.4953',
    'M4.31152 8.7561H7.83046',
    'M4.31152 11.3651H9.36598',
  ],
  other: [
    'M3.75275 14.271H12.2473C12.7749 14.271 13.2027 13.8433 13.2027 13.3156V5.91732C13.2027 5.65958 13.0985 5.41276 12.9139 5.23293L9.59477 2.00011C9.4164 1.82636 9.17717 1.72913 8.9282 1.72913H3.75275C3.22511 1.72913 2.79736 2.15686 2.79736 2.68451V13.3156C2.79736 13.8433 3.22511 14.271 3.75275 14.271Z',
    'M8.84888 1.83838V4.94133C8.84888 5.46896 9.2766 5.89671 9.80426 5.89671H13.157',
  ],
};

/**
 * Swap a DSH globe linkIcon `<svg>` inside an un-rewritten `file://` anchor
 * for the matching native file-type glyph. No-op if the anchor lacks a linkIcon.
 */
export function replaceGlobeWithNativeFileIcon(link: HTMLAnchorElement, filePath: string): void {
  if (link.dataset.agyNativeIcon === 'true') return;
  const svg = link.querySelector('svg[class*="linkIcon"]');
  if (!svg || typeof document === 'undefined' || typeof document.createElementNS !== 'function') return;

  const kind = classifyNativeGlyphKind(filePath);
  const paths = NATIVE_GLYPH_PATHS[kind];
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke-width', '1.25');
  svg.setAttribute('aria-hidden', 'true');
  while (svg.firstChild) svg.removeChild(svg.firstChild);
  for (const d of paths) {
    const pathEl = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    pathEl.setAttribute('vector-effect', 'non-scaling-stroke');
    pathEl.setAttribute('d', d);
    pathEl.setAttribute('stroke', 'currentColor');
    svg.appendChild(pathEl);
  }
  link.dataset.agyNativeIcon = 'true';
}
