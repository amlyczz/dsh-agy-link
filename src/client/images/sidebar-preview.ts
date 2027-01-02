// Native DSH right-sidebar media previewers (video, audio, extended images).
//
// Registers three `DocumentPreviewDefinition` entries (`loading: 'renderer'`)
// with DSH's `documentPreviews` service plus their matching keyed
// `sidebar.right.tab.document` React slot renderers. DSH's own PreviewFrame
// owns the 38px header bar (path, reload, OpenPathAction with "Show file location"),
// so these bodies render only the media stage and wire native `useContextMenu`.
import { getStatusSnapshot, subscribeStatusSnapshot } from '../status.ts';
import { NS } from '../locales.ts';
import { h, useEffect, useState } from '../react.ts';
import { translateOr } from '../i18n-bridge.ts';
import {
  buildMediaUrl,
  isRemoteUrl,
  probeMediaError,
  triggerBrowserDownload,
} from './media.ts';
import { readClientService, resolveSessionDirectory } from './native-bridge.ts';
import { injectStyles } from './styles.ts';

export const SIDEBAR_VIDEO_ID = 'dsh-agy-link/video';
export const SIDEBAR_AUDIO_ID = 'dsh-agy-link/audio';
export const SIDEBAR_IMAGE_COMPAT_ID = 'dsh-agy-link/image-compat';

export const SIDEBAR_VIDEO_EXTENSIONS = [
  '.mp4', '.m4v', '.webm', '.mov', '.mkv', '.ogv', '.avi', '.flv', '.wmv',
] as const;

export const SIDEBAR_AUDIO_EXTENSIONS = [
  '.mp3', '.wav', '.ogg', '.m4a', '.aac', '.flac', '.opus',
] as const;

// Standard web images (.png/.jpg/.webp/.gif/.svg/.bmp/.ico) keep DSH's built-in
// image previewer; we extend the sidebar with formats requiring host compat or
// missing from DSH's built-in image list (including .avif).
export const SIDEBAR_IMAGE_COMPAT_EXTENSIONS = [
  '.tif', '.tiff', '.heic', '.heif', '.avif',
] as const;

export interface SidebarDocumentContentLike {
  kind?: string;
  revision?: number;
  absolutePath?: string;
  loaded?: (version?: string) => void;
  failed?: () => void;
  reload?: () => void;
}

export interface SidebarDocumentSlotProps {
  resourceAddress?: string;
  content?: SidebarDocumentContentLike;
  absolutePath?: string;
  sessionId?: string;
  useContextMenu?: () => { getTriggerProps?: (target: unknown) => Record<string, unknown> };
}

interface DocumentPreviewsServiceLike {
  register?: (definition: Record<string, unknown>) => (() => void) | undefined;
}

interface SidebarPreviewContextLike {
  get?: (name: string) => unknown;
  inject?: (deps: string[], apply: (scope: SidebarPreviewContextLike) => unknown) => unknown;
  effect?: (setup: () => () => void, label?: string) => unknown;
  slots?: {
    inject?: (name: string, register: () => () => void) => void;
    register?: (opts: Record<string, unknown>, Component: (props?: unknown) => unknown) => () => void;
  };
  [key: string]: unknown;
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function extractSessionIdFromAddress(resourceAddress: string): string {
  const match = /^dsh-resource:\/\/file\/session\/([^/]+)\//i.exec((resourceAddress || '').trim());
  return match ? safeDecode(match[1] ?? '') : '';
}

/**
 * Resolve a DSH sidebar `dsh-resource://file/session/<sessionId>/<path>` address
 * back to an absolute filesystem path suitable for `/plugins/agy-link/media`.
 */
export function resolveSidebarResourcePath(
  ctx: unknown,
  resourceAddress: string,
  metaAbsolutePath?: string,
): string {
  if (typeof metaAbsolutePath === 'string' && metaAbsolutePath.trim() !== '') {
    return metaAbsolutePath.trim();
  }
  const addr = (resourceAddress || '').trim();
  if (!addr) return '';
  const match = /^dsh-resource:\/\/file\/session\/([^/]+)\/(.*)$/i.exec(addr);
  if (match) {
    const sid = safeDecode(match[1] ?? '');
    const decodedRel = (match[2] ?? '')
      .split('/')
      .map(safeDecode)
      .join('/')
      .replace(/\\/g, '/');
    if (/^[A-Za-z]:\//.test(decodedRel) || decodedRel.startsWith('/') || decodedRel.startsWith('//')) {
      return decodedRel;
    }
    const cwd = resolveSessionDirectory(ctx, sid);
    if (cwd) {
      return `${cwd}/${decodedRel.replace(/^\/+/, '')}`;
    }
    return decodedRel;
  }
  if (addr.startsWith('file://')) {
    let p = addr.slice(7);
    if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
    return safeDecode(p).replace(/\\/g, '/');
  }
  return addr;
}

type SidebarMediaKind = 'video' | 'audio' | 'image';

function withCacheBust(url: string, nonce: number): string {
  if (nonce <= 0) return url;
  return `${url}${url.includes('?') ? '&' : '?'}_r=${nonce}`;
}

function resolveContextTriggerProps(
  props: SidebarDocumentSlotProps,
  kind: SidebarMediaKind,
  resourceAddress: string,
  filePath: string,
  fileName: string,
  mediaSrc: string,
): Record<string, unknown> {
  const menuApi = typeof props.useContextMenu === 'function' ? props.useContextMenu() : undefined;
  if (typeof menuApi?.getTriggerProps !== 'function') return {};
  const sessionId = props.sessionId || extractSessionIdFromAddress(resourceAddress);
  if (!sessionId || !filePath) return {};
  const target = kind === 'image'
    ? { kind: 'image', value: { sessionId, path: filePath, url: mediaSrc, name: fileName } }
    : { kind: 'file', value: { sessionId, path: filePath } };
  const result = menuApi.getTriggerProps(target);
  return result && typeof result === 'object' ? result : {};
}

function renderSidebarMediaError(opts: {
  filePath: string;
  fileName: string;
  errorMsg: string;
  onReload: () => void;
}): unknown {
  return h(
    'div',
    { className: 'agy-sidebar-media-error', role: 'alert' },
    h(
      'svg',
      {
        className: 'agy-sidebar-media-error-icon',
        width: 32,
        height: 32,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.5,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      h('circle', { cx: 12, cy: 12, r: 9 }),
      h('line', { x1: 12, y1: 8, x2: 12, y2: 12 }),
      h('line', { x1: 12, y1: 16, x2: 12.01, y2: 16 }),
    ),
    h('p', { className: 'agy-sidebar-media-error-title' }, translateOr('lightbox.unavailableTitle', 'Preview unavailable')),
    h('p', { className: 'agy-sidebar-media-error-detail' }, opts.errorMsg),
    h(
      'div',
      { className: 'agy-sidebar-media-error-actions' },
      h(
        'button',
        { type: 'button', className: 'agy-sidebar-media-retry', 'data-agy-action': 'retry', onClick: opts.onReload },
        translateOr('sidebarMedia.retry', 'Reload'),
      ),
      opts.filePath
        ? h(
            'button',
            {
              type: 'button',
              className: 'agy-sidebar-media-retry',
              'data-agy-action': 'download',
              onClick: () => triggerBrowserDownload(opts.filePath, opts.fileName),
            },
            translateOr('sidebarMedia.download', 'Download'),
          )
        : null,
    ),
  );
}

function renderSidebarMediaElement(opts: {
  kind: SidebarMediaKind;
  fileName: string;
  mediaSrc: string;
  contextProps: Record<string, unknown>;
  onLoaded: () => void;
  onVideoError: () => void;
  onFailure: (url: string) => void;
}): unknown {
  if (opts.kind === 'video') {
    return h('video', {
      ...opts.contextProps,
      className: 'agy-sidebar-media-video',
      src: opts.mediaSrc,
      controls: true,
      playsInline: true,
      preload: 'metadata',
      onLoadedMetadata: opts.onLoaded,
      onLoadedData: opts.onLoaded,
      onError: opts.onVideoError,
    });
  }
  if (opts.kind === 'audio') {
    return h(
      'div',
      { ...opts.contextProps, className: 'agy-sidebar-media-audio-box' },
      h('div', { className: 'agy-sidebar-media-audio-name', title: opts.fileName }, opts.fileName),
      h('audio', {
        className: 'agy-sidebar-media-audio',
        src: opts.mediaSrc,
        controls: true,
        preload: 'metadata',
        onLoadedMetadata: opts.onLoaded,
        onCanPlay: opts.onLoaded,
        onError: () => opts.onFailure(opts.mediaSrc),
      }),
    );
  }
  return h('img', {
    ...opts.contextProps,
    className: 'agy-sidebar-media-img',
    src: opts.mediaSrc,
    alt: opts.fileName,
    onLoad: opts.onLoaded,
    onError: () => opts.onFailure(opts.mediaSrc),
  });
}

function createSidebarMediaRenderer(
  ctx: unknown,
  kind: SidebarMediaKind,
): (props?: unknown) => unknown {
  return function SidebarMediaPreview(rawProps?: unknown): unknown {
    const props = (rawProps ?? {}) as SidebarDocumentSlotProps;
    const resourceAddress = props.resourceAddress ?? '';
    const content = props.content;
    const revision = content?.revision ?? 0;
    const filePath = resolveSidebarResourcePath(
      ctx,
      resourceAddress,
      props.absolutePath ?? content?.absolutePath,
    );
    const fileName = (filePath.split(/[/\\]/).pop() || resourceAddress || kind).trim();

    const [compatAttempted, setCompatAttempted] = useState(false);
    const [loading, setLoading] = useState(true);
    const [transcoding, setTranscoding] = useState(false);
    const [errorMsg, setErrorMsg] = useState<string | null>(null);
    const [nonce, setNonce] = useState(0);

    useEffect(() => {
      injectStyles();
    }, []);

    useEffect(() => {
      setCompatAttempted(false);
      setLoading(true);
      setTranscoding(false);
      setErrorMsg(null);
      setNonce(0);
    }, [resourceAddress, revision]);

    const mediaSrc = filePath
      ? withCacheBust(
          buildMediaUrl(filePath, kind === 'video' && compatAttempted ? { compat: true } : undefined),
          nonce,
        )
      : '';

    const contextProps = resolveContextTriggerProps(props, kind, resourceAddress, filePath, fileName, mediaSrc);

    const handleLoaded = (): void => {
      setLoading(false);
      setTranscoding(false);
      setErrorMsg(null);
      content?.loaded?.(String(revision));
    };

    const handleFailure = (urlToProbe: string): void => {
      setLoading(false);
      setTranscoding(false);
      setErrorMsg(
        translateOr(
          'lightbox.unavailableHint',
          'The file may still be generating, may have moved, or needs an external app.',
        ),
      );
      content?.failed?.();
      void probeMediaError(urlToProbe).then((detail) => {
        setErrorMsg(detail);
      });
    };

    const handleVideoError = (): void => {
      if (!compatAttempted && filePath && !isRemoteUrl(filePath)) {
        setCompatAttempted(true);
        setLoading(true);
        setTranscoding(true);
        setErrorMsg(null);
        return;
      }
      handleFailure(mediaSrc);
    };

    const handleReload = (): void => {
      setCompatAttempted(false);
      setLoading(true);
      setTranscoding(false);
      setErrorMsg(null);
      setNonce((n) => n + 1);
      content?.reload?.();
    };

    const statusBanner = errorMsg !== null
      ? renderSidebarMediaError({ filePath, fileName, errorMsg, onReload: handleReload })
      : loading
        ? h(
            'div',
            { className: 'agy-sidebar-media-status', role: 'status' },
            h('span', { className: 'agy-sidebar-media-spinner', 'aria-hidden': 'true' }),
            h('span', null, transcoding
              ? translateOr('sidebarMedia.transcoding', 'Transcoding to browser-compatible MP4…')
              : translateOr('lightbox.loading', 'Loading media…')),
          )
        : null;

    const mediaNode = filePath && errorMsg === null
      ? renderSidebarMediaElement({
          kind,
          fileName,
          mediaSrc,
          contextProps,
          onLoaded: handleLoaded,
          onVideoError: handleVideoError,
          onFailure: handleFailure,
        })
      : null;

    return h(
      'div',
      { className: 'agy-sidebar-media', 'data-agy-sidebar-media': kind },
      h('div', { className: 'agy-sidebar-media-stage' }, statusBanner, mediaNode),
    );
  };
}

function buildDefinitions(): Array<Record<string, unknown>> {
  return [
    {
      id: SIDEBAR_VIDEO_ID,
      extensions: [...SIDEBAR_VIDEO_EXTENSIONS],
      binaryExtensions: [...SIDEBAR_VIDEO_EXTENSIONS],
      priority: 'extension',
      title: () => translateOr('sidebarMedia.videoTitle', 'Video Preview'),
      loading: 'renderer',
      wrap: false,
    },
    {
      id: SIDEBAR_AUDIO_ID,
      extensions: [...SIDEBAR_AUDIO_EXTENSIONS],
      binaryExtensions: [...SIDEBAR_AUDIO_EXTENSIONS],
      priority: 'extension',
      title: () => translateOr('sidebarMedia.audioTitle', 'Audio Preview'),
      loading: 'renderer',
      wrap: false,
    },
    {
      id: SIDEBAR_IMAGE_COMPAT_ID,
      extensions: [...SIDEBAR_IMAGE_COMPAT_EXTENSIONS],
      binaryExtensions: [...SIDEBAR_IMAGE_COMPAT_EXTENSIONS],
      priority: 'extension',
      title: () => translateOr('sidebarMedia.imageTitle', 'Extended Image Preview'),
      loading: 'renderer',
      wrap: false,
    },
  ];
}

function runDisposers(disposers: readonly (() => void)[], label: string): void {
  for (const dispose of disposers) {
    try {
      dispose();
    } catch (err) {
      console.warn(`[dsh-agy-link] ${label}:`, err);
    }
  }
}

// Keep host injections stable across toggles, including when DSH reinjects a service.
function followMediaSetting(register: () => () => void): () => void {
  let dispose: (() => void) | undefined;
  const sync = () => {
    if (getStatusSnapshot()?.enhanceMediaLinks !== false) {
      dispose ??= register();
    } else {
      dispose?.();
      dispose = undefined;
    }
  };
  sync();
  const unsubscribe = subscribeStatusSnapshot(sync);
  return () => {
    unsubscribe();
    dispose?.();
    dispose = undefined;
  };
}

function registerPreviewDefinitions(ctx: SidebarPreviewContextLike): () => void {
  const registerAll = (scope: SidebarPreviewContextLike): (() => void) => {
    const previews = readClientService<DocumentPreviewsServiceLike>(scope, 'documentPreviews');
    if (typeof previews?.register !== 'function') return () => {};
    const disposers: Array<() => void> = [];
    for (const def of buildDefinitions()) {
      try {
        const d = previews.register(def);
        if (typeof d === 'function') disposers.push(d);
      } catch (err) {
        console.warn('[dsh-agy-link] sidebar documentPreview registration failed:', err);
      }
    }
    return () => runDisposers(disposers, 'sidebar documentPreview dispose failed');
  };

  if (typeof ctx.inject !== 'function') {
    return followMediaSetting(() => registerAll(ctx));
  }
  const fiber = ctx.inject(['documentPreviews'], (scope) => {
    const setup = () => followMediaSetting(() => registerAll(scope));
    if (typeof scope.effect !== 'function') return setup();
    scope.effect(setup, 'agy-link: sidebar documentPreviews');
    return undefined;
  }) as { dispose?: () => unknown } | undefined;

  return () => {
    try {
      fiber?.dispose?.();
    } catch {
      return;
    }
  };
}

/**
 * Install DSH native right-sidebar video, audio, and extended image previews.
 * Degrades cleanly to a no-op on hosts without `documentPreviews` or `slots`.
 */
export function installSidebarMediaPreviews(ctx: SidebarPreviewContextLike): () => void {
  const disposers: Array<() => void> = [];
  disposers.push(registerPreviewDefinitions(ctx));

  const slots = ctx.slots;
  if (typeof slots?.inject === 'function' && typeof slots?.register === 'function') {
    const VideoRenderer = createSidebarMediaRenderer(ctx, 'video');
    const AudioRenderer = createSidebarMediaRenderer(ctx, 'audio');
    const ImageRenderer = createSidebarMediaRenderer(ctx, 'image');

    let disposed = false;
    let cleanup = () => {};
    try {
      const registerSlots = () => {
        const d1 = slots.register!(
          { name: 'sidebar.right.tab.document', key: SIDEBAR_VIDEO_ID, locale: NS },
          VideoRenderer,
        );
        const d2 = slots.register!(
          { name: 'sidebar.right.tab.document', key: SIDEBAR_AUDIO_ID, locale: NS },
          AudioRenderer,
        );
        const d3 = slots.register!(
          { name: 'sidebar.right.tab.document', key: SIDEBAR_IMAGE_COMPAT_ID, locale: NS },
          ImageRenderer,
        );
        return () => runDisposers([d3, d2, d1], 'sidebar document slot dispose failed');
      };
      slots.inject('sidebar.right.tab.document', () => {
        if (disposed) return () => {};
        cleanup = followMediaSetting(registerSlots);
        return cleanup;
      });
    } catch (err) {
      console.warn('[dsh-agy-link] sidebar document slot registration failed:', err);
    }

    disposers.push(() => {
      disposed = true;
      cleanup();
    });
  }

  return () => runDisposers(disposers.reverse(), 'sidebar preview teardown failed');
}
