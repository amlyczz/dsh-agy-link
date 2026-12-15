// Fullscreen image & media lightbox (modern glassmorphism, video player, zoom, pan, copy image, copy path, download, sidebar, reveal).
import { injectStyles } from './styles.ts';
import {
  buildMediaUrl,
  isRemoteUrl,
  isVideoFile,
  openInSystem,
  probeMediaError,
  shouldUseBuiltInMediaOnly,
  triggerBrowserDownload,
} from './media.ts';
import { copyImageToClipboard } from './clipboard.ts';
import { translateOr } from '../i18n-bridge.ts';
import { acquireOverlaySuspend } from '../scroll-guard.ts';

let lightboxOverlay: HTMLElement | null = null;
let activeLightboxCleanup: (() => void) | null = null;
let activeLightboxRelease: (() => void) | null = null;
let currentLightboxImg: HTMLImageElement | null = null;
let lightboxScale = 1.0;
let lightboxTranslateX = 0;
let lightboxTranslateY = 0;
let isDraggingLightbox = false;
let dragStartX = 0;
let dragStartY = 0;

// Hook wired by scanner.ts so lightbox/audio can open files in DSH's right
// sidebar without creating a circular import between lightbox.ts and scanner.ts.
let sidebarOpener: ((rawPath: string) => boolean) | null = null;
let sidebarAvailability: (() => boolean) | null = null;

export function setLightboxSidebarOpener(
  openFn: ((rawPath: string) => boolean) | null,
  canOpenFn?: (() => boolean) | null,
): void {
  sidebarOpener = openFn;
  sidebarAvailability = canOpenFn ?? null;
}

export function canOpenLightboxSidebar(): boolean {
  return sidebarOpener !== null && (sidebarAvailability ? sidebarAvailability() : true);
}

export function openLightboxSidebar(rawPath: string): boolean {
  return sidebarOpener ? sidebarOpener(rawPath) : false;
}

export function showToast(message: string, duration = 2200): void {
  if (typeof document === 'undefined') return;
  const existing = document.querySelector('.agy-toast');
  if (existing) existing.remove();

  const toast = document.createElement('div');
  toast.className = 'agy-toast';
  toast.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#34d399" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>';
  const label = document.createElement('span');
  label.textContent = message;
  toast.appendChild(label);
  document.body.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add('show'));
  setTimeout(() => {
    toast.classList.remove('show');
    setTimeout(() => toast.remove(), 250);
  }, duration);
}

function createActionButtons(rawPath: string | undefined, isVideo: boolean, callbacks: {
  onZoomIn: () => void;
  onZoomOut: () => void;
  onReset: () => void;
  onCopyImage: () => Promise<boolean>;
  onClose: () => void;
}): { actions: HTMLElement; flashCopyImageCopied: () => void } {
  const actions = document.createElement('div');
  actions.className = 'agy-lightbox-actions';

  let flashCopyImageCopied = (): void => {};

  if (!isVideo) {
    const btnZoomIn = document.createElement('button');
    btnZoomIn.className = 'agy-lightbox-btn';
    btnZoomIn.title = translateOr('lightbox.zoomIn', 'Zoom in');
    btnZoomIn.innerHTML = '<span class="agy-lightbox-btn-icon"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line><line x1="11" y1="8" x2="11" y2="14"></line><line x1="8" y1="11" x2="14" y2="11"></line></svg></span><span class="agy-btn-text">' + translateOr('lightbox.zoomInChip', 'Zoom in') + '</span><span style="display:none">🔍+</span>';
    btnZoomIn.onclick = (e) => { e.stopPropagation(); callbacks.onZoomIn(); };

    const btnZoomOut = document.createElement('button');
    btnZoomOut.className = 'agy-lightbox-btn';
    btnZoomOut.title = translateOr('lightbox.zoomOut', 'Zoom out');
    btnZoomOut.innerHTML = '<span class="agy-lightbox-btn-icon"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line><line x1="8" y1="11" x2="14" y2="11"></line></svg></span><span class="agy-btn-text">' + translateOr('lightbox.zoomOutChip', 'Zoom out') + '</span><span style="display:none">🔍-</span>';
    btnZoomOut.onclick = (e) => { e.stopPropagation(); callbacks.onZoomOut(); };

    const btnReset = document.createElement('button');
    btnReset.className = 'agy-lightbox-btn';
    btnReset.title = translateOr('lightbox.reset', 'Actual size (1:1)');
    btnReset.innerHTML = '<span class="agy-lightbox-btn-icon"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"></path></svg></span><span class="agy-btn-text">1:1</span>';
    btnReset.onclick = (e) => { e.stopPropagation(); callbacks.onReset(); };

    const copyImgMarkup = '<span class="agy-lightbox-btn-icon"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect><circle cx="8.5" cy="8.5" r="1.5"></circle><polyline points="21 15 16 10 5 21"></polyline></svg></span><span class="agy-btn-text">' + translateOr('lightbox.copyImageChip', 'Copy image') + '</span>';
    const btnCopyImage = document.createElement('button');
    btnCopyImage.className = 'agy-lightbox-btn';
    btnCopyImage.dataset.agyAction = 'copy-image';
    btnCopyImage.title = translateOr('lightbox.copyImage', 'Copy image to clipboard (Ctrl/Cmd+C)');
    btnCopyImage.innerHTML = copyImgMarkup;
    let copyResetTimer: ReturnType<typeof setTimeout> | null = null;
    flashCopyImageCopied = () => {
      if (copyResetTimer) clearTimeout(copyResetTimer);
      btnCopyImage.innerHTML = '<span class="agy-btn-text">' + translateOr('lightbox.copiedChip', '✓ Copied') + '</span>';
      copyResetTimer = setTimeout(() => {
        btnCopyImage.innerHTML = copyImgMarkup;
        copyResetTimer = null;
      }, 1500);
    };
    btnCopyImage.onclick = (e) => {
      e.stopPropagation();
      void callbacks.onCopyImage();
    };

    actions.appendChild(btnZoomIn);
    actions.appendChild(btnZoomOut);
    actions.appendChild(btnReset);
    actions.appendChild(btnCopyImage);
  }

  if (rawPath) {
    const builtInOnly = shouldUseBuiltInMediaOnly();

    if (canOpenLightboxSidebar()) {
      const btnSidebar = document.createElement('button');
      btnSidebar.className = 'agy-lightbox-btn';
      btnSidebar.dataset.agyAction = 'sidebar';
      btnSidebar.title = translateOr('lightbox.sidebarTitle', 'Open in the DSH right sidebar');
      btnSidebar.innerHTML = '<span class="agy-lightbox-btn-icon"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect><line x1="15" y1="3" x2="15" y2="21"></line></svg></span><span class="agy-btn-text">' + translateOr('lightbox.sidebarChip', 'Sidebar') + '</span>';
      btnSidebar.onclick = (e) => {
        e.stopPropagation();
        if (openLightboxSidebar(rawPath)) {
          const fileName = rawPath.split(/[/\\]/).pop() || rawPath;
          showToast(translateOr('file.openedInSidebar', 'Opened in the sidebar: {name}', { name: fileName }));
          callbacks.onClose();
        }
      };
      actions.appendChild(btnSidebar);
    }

    const btnDownload = document.createElement('button');
    btnDownload.className = 'agy-lightbox-btn';
    btnDownload.dataset.agyAction = 'download';
    btnDownload.title = translateOr('lightbox.downloadTitle', 'Download original file to this device');
    btnDownload.innerHTML = '<span class="agy-lightbox-btn-icon"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg></span><span class="agy-btn-text">' + translateOr('lightbox.downloadChip', 'Download') + '</span>';
    btnDownload.onclick = (e) => {
      e.stopPropagation();
      triggerBrowserDownload(rawPath);
    };
    actions.appendChild(btnDownload);

    if (!builtInOnly) {
      const btnOpen = document.createElement('button');
      btnOpen.className = 'agy-lightbox-btn';
      btnOpen.dataset.agyAction = 'open';
      btnOpen.title = translateOr('lightbox.openWithApp', 'Open with the default app');
      btnOpen.innerHTML = '<span class="agy-lightbox-btn-icon"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg></span><span class="agy-btn-text">' + translateOr('lightbox.openChip', 'Open') + '</span>';
      btnOpen.onclick = (e) => {
        e.stopPropagation();
        openInSystem(rawPath, false).then((res) => {
          showToast(res.ok ? translateOr('lightbox.openedInApp', 'Opened in the system app') : translateOr('lightbox.openFailed', 'Could not open: {error}', { error: res.error || translateOr('lightbox.unknownError', 'unknown error') }));
        });
      };
      actions.appendChild(btnOpen);

      const btnReveal = document.createElement('button');
      btnReveal.className = 'agy-lightbox-btn';
      btnReveal.dataset.agyAction = 'reveal';
      btnReveal.title = translateOr('lightbox.reveal', 'Reveal in the file manager');
      btnReveal.innerHTML = '<span class="agy-lightbox-btn-icon"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg></span><span class="agy-btn-text">' + translateOr('lightbox.revealChip', 'Reveal') + '</span>';
      btnReveal.onclick = (e) => {
        e.stopPropagation();
        openInSystem(rawPath, true).then((res) => {
          showToast(res.ok ? translateOr('lightbox.revealed', 'Revealed in the file manager') : translateOr('lightbox.revealFailedDetail', 'Could not reveal: {error}', { error: res.error || translateOr('lightbox.unknownError', 'unknown error') }));
        });
      };
      actions.appendChild(btnReveal);
    }

    const btnCopyPath = document.createElement('button');
    btnCopyPath.className = 'agy-lightbox-btn';
    btnCopyPath.title = translateOr('lightbox.copyPath', 'Copy the full file path');
    btnCopyPath.innerHTML = '<span class="agy-lightbox-btn-icon"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg></span><span class="agy-btn-text">' + translateOr('lightbox.copyChip', 'Copy path') + '</span>';
    btnCopyPath.onclick = (e) => {
      e.stopPropagation();
      if (navigator.clipboard) {
        navigator.clipboard.writeText(rawPath).then(() => {
          showToast(translateOr('lightbox.pathCopied', 'File path copied to the clipboard'));
          btnCopyPath.innerHTML = '<span class="agy-btn-text">' + translateOr('lightbox.copiedChip', '✓ Copied') + '</span>';
          setTimeout(() => {
            btnCopyPath.innerHTML = '<span class="agy-lightbox-btn-icon"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg></span><span class="agy-btn-text">' + translateOr('lightbox.copyChip', 'Copy path') + '</span>';
          }, 1500);
        }).catch(() => {});
      }
    };
    actions.appendChild(btnCopyPath);
  }

  const divider = document.createElement('div');
  divider.className = 'agy-lightbox-divider';
  actions.appendChild(divider);

  const btnClose = document.createElement('button');
  btnClose.className = 'agy-lightbox-btn agy-lightbox-btn-close';
  btnClose.title = translateOr('lightbox.close', 'Close (ESC)');
  btnClose.innerHTML = '<span class="agy-lightbox-btn-icon"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg></span><span class="agy-btn-text">' + translateOr('lightbox.closeChip', 'Close') + '</span><span style="display:none">✕ ' + translateOr('lightbox.closeChip', 'Close') + '</span>';
  btnClose.onclick = (e) => { e.stopPropagation(); callbacks.onClose(); };
  actions.appendChild(btnClose);

  return { actions, flashCopyImageCopied };
}

function buildErrorCard(
  rawPath: string | undefined,
  src: string,
  onRetry: () => void,
): { card: HTMLElement; setDetail: (detail: string) => void } {
  const errorCard = document.createElement('div');
  errorCard.className = 'agy-lightbox-error-card';
  errorCard.style.display = 'none';

  const errorIcon = document.createElement('div');
  errorIcon.className = 'agy-lightbox-error-icon';
  errorIcon.innerHTML = '<svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="#f87171" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>';

  const errorTitle = document.createElement('div');
  errorTitle.className = 'agy-lightbox-error-title';
  errorTitle.textContent = translateOr('lightbox.unavailableTitle', 'Preview unavailable');

  const errorDesc = document.createElement('div');
  errorDesc.className = 'agy-lightbox-error-desc';
  errorDesc.textContent = rawPath || src;

  const errorHint = document.createElement('div');
  errorHint.className = 'agy-lightbox-error-hint';
  errorHint.textContent = translateOr('lightbox.unavailableHint', 'The file may still be generating, may have moved, or needs an external app.');

  errorCard.appendChild(errorIcon);
  errorCard.appendChild(errorTitle);
  errorCard.appendChild(errorDesc);
  errorCard.appendChild(errorHint);

  const btnRow = document.createElement('div');
  btnRow.style.cssText = 'display:flex;gap:8px;margin-top:14px;flex-wrap:wrap;justify-content:center;';

  const btnRetry = document.createElement('button');
  btnRetry.className = 'agy-lightbox-btn';
  btnRetry.dataset.agyAction = 'retry';
  btnRetry.textContent = translateOr('lightbox.retryChip', 'Retry');
  btnRetry.onclick = (e) => {
    e.stopPropagation();
    onRetry();
  };
  btnRow.appendChild(btnRetry);

  if (rawPath) {
    const btnDownload = document.createElement('button');
    btnDownload.className = 'agy-lightbox-btn';
    btnDownload.dataset.agyAction = 'download';
    btnDownload.textContent = translateOr('lightbox.downloadChip', 'Download');
    btnDownload.onclick = (e) => {
      e.stopPropagation();
      triggerBrowserDownload(rawPath);
    };
    btnRow.appendChild(btnDownload);

    if (!shouldUseBuiltInMediaOnly()) {
      const btnOpen = document.createElement('button');
      btnOpen.className = 'agy-lightbox-btn';
      btnOpen.dataset.agyAction = 'reveal';
      btnOpen.textContent = translateOr('lightbox.revealAction', 'Reveal in the file manager');
      btnOpen.onclick = (e) => {
        e.stopPropagation();
        openInSystem(rawPath, true).then((r) => {
          showToast(r.ok ? translateOr('lightbox.revealed', 'Revealed in the file manager') : translateOr('lightbox.revealFailed', 'Could not locate the file'));
        });
      };
      btnRow.appendChild(btnOpen);
    }
  }

  errorCard.appendChild(btnRow);

  return {
    card: errorCard,
    setDetail: (detail: string) => {
      errorHint.textContent = detail;
    },
  };
}

/**
 * Open fullscreen Lightbox modal
 */
export function openLightbox(src: string, title = 'Image Preview', rawPath?: string): void {
  if (typeof document === 'undefined') return;
  injectStyles();

  if (lightboxOverlay) closeActiveLightbox();

  lightboxScale = 1.0;
  lightboxTranslateX = 0;
  lightboxTranslateY = 0;

  const overlay = document.createElement('div');
  overlay.className = 'agy-lightbox-backdrop';

  const isVideo = isVideoFile(rawPath || src);

  const header = document.createElement('div');
  header.className = 'agy-lightbox-header';

  const tagEl = document.createElement('span');
  tagEl.className = 'agy-lightbox-tag';
  tagEl.textContent = isVideo ? 'VIDEO' : 'IMG';
  header.appendChild(tagEl);

  const titleEl = document.createElement('div');
  titleEl.className = 'agy-lightbox-title';
  titleEl.textContent = title;
  header.appendChild(titleEl);

  const body = document.createElement('div');
  body.className = 'agy-lightbox-body';

  const imgWrap = document.createElement('div');
  imgWrap.className = 'agy-lightbox-img-wrap';

  const updateTransform = () => {
    imgWrap.style.transform = `translate(${lightboxTranslateX}px, ${lightboxTranslateY}px) scale(${lightboxScale})`;
  };

  const cleanupListeners = () => {
    window.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('mousemove', onMouseMove);
    window.removeEventListener('mouseup', onMouseUp);
  };
  const releaseOverlay = acquireOverlaySuspend();
  activeLightboxRelease = releaseOverlay;
  const closeLightbox = () => {
    cleanupListeners();
    if (activeLightboxCleanup === cleanupListeners) activeLightboxCleanup = null;
    if (activeLightboxRelease === releaseOverlay) activeLightboxRelease = null;
    releaseOverlay();
    if (lightboxOverlay === overlay) currentLightboxImg = null;
    overlay.classList.remove('open');
    setTimeout(() => {
      overlay.remove();
      if (lightboxOverlay === overlay) lightboxOverlay = null;
    }, 200);
  };

  let flashCopied = (): void => {};
  const handleCopyImage = async (): Promise<boolean> => {
    if (isVideo) return false;
    const res = await copyImageToClipboard(src, currentLightboxImg);
    if (res.ok) {
      showToast(translateOr('lightbox.imageCopied', 'Image copied to the clipboard'));
      flashCopied();
      return true;
    }
    showToast(translateOr('lightbox.copyImageFailed', 'Could not copy image: {error}', {
      error: res.error || translateOr('lightbox.unknownError', 'unknown error'),
    }));
    return false;
  };

  const { actions, flashCopyImageCopied } = createActionButtons(rawPath, isVideo, {
    onZoomIn: () => {
      lightboxScale = Math.min(lightboxScale * 1.3, 5.0);
      updateTransform();
    },
    onZoomOut: () => {
      lightboxScale = Math.max(lightboxScale / 1.3, 0.2);
      updateTransform();
    },
    onReset: () => {
      lightboxScale = 1.0;
      lightboxTranslateX = 0;
      lightboxTranslateY = 0;
      updateTransform();
    },
    onCopyImage: handleCopyImage,
    onClose: closeLightbox,
  });
  flashCopied = flashCopyImageCopied;

  header.appendChild(actions);
  overlay.appendChild(header);

  const spinner = document.createElement('div');
  spinner.className = 'agy-lightbox-spinner';
  const spinnerRing = document.createElement('div');
  spinnerRing.className = 'agy-lightbox-spinner-ring';
  const spinnerText = document.createElement('div');
  spinnerText.className = 'agy-lightbox-spinner-text';
  spinnerText.textContent = translateOr('lightbox.loading', 'Loading media…');
  spinner.appendChild(spinnerRing);
  spinner.appendChild(spinnerText);

  let retryLoad: () => void = () => {};
  const { card: errorCard, setDetail: setErrorDetail } = buildErrorCard(rawPath, src, () => retryLoad());

  if (isVideo) {
    const video = document.createElement('video');
    video.className = 'agy-lightbox-video';
    video.src = src;
    video.controls = true;
    video.autoplay = true;
    video.loop = true;
    video.playsInline = true;

    let triedCompat = false;
    let currentSrc = src;

    const showReady = (): void => {
      spinner.style.display = 'none';
      video.style.display = '';
      errorCard.style.display = 'none';
    };

    video.onerror = () => {
      if (!triedCompat && rawPath && !isRemoteUrl(rawPath) && !currentSrc.includes('compat=1')) {
        triedCompat = true;
        currentSrc = buildMediaUrl(rawPath, { compat: true });
        spinnerText.textContent = translateOr('lightbox.transcoding', 'Transcoding video for browser playback…');
        spinner.style.display = 'flex';
        errorCard.style.display = 'none';
        video.style.display = '';
        video.src = currentSrc;
        try { video.load(); } catch { /* jsdom */ }
        return;
      }
      spinner.style.display = 'none';
      video.style.display = 'none';
      errorCard.style.display = 'flex';
      void probeMediaError(currentSrc).then((reason) => {
        if (overlay.isConnected) setErrorDetail(reason);
      });
    };
    video.onloadedmetadata = showReady;
    video.onloadeddata = showReady;

    retryLoad = () => {
      triedCompat = false;
      currentSrc = src;
      spinnerText.textContent = translateOr('lightbox.loading', 'Loading media…');
      spinner.style.display = 'flex';
      errorCard.style.display = 'none';
      video.style.display = '';
      video.src = currentSrc;
      try { video.load(); } catch { /* jsdom */ }
    };

    imgWrap.appendChild(spinner);
    imgWrap.appendChild(video);
    imgWrap.appendChild(errorCard);
  } else {
    const img = document.createElement('img');
    img.className = 'agy-lightbox-img';
    img.src = src;
    img.alt = title;
    currentLightboxImg = img;

    img.onerror = () => {
      spinner.style.display = 'none';
      img.style.display = 'none';
      errorCard.style.display = 'flex';
      void probeMediaError(src).then((reason) => {
        if (overlay.isConnected) setErrorDetail(reason);
      });
    };
    img.onload = () => {
      spinner.style.display = 'none';
      img.style.display = '';
      errorCard.style.display = 'none';
    };

    retryLoad = () => {
      spinnerText.textContent = translateOr('lightbox.loading', 'Loading media…');
      spinner.style.display = 'flex';
      errorCard.style.display = 'none';
      img.style.display = '';
      img.src = `${src}${src.includes('?') ? '&' : '?'}_r=${Date.now()}`;
    };

    imgWrap.appendChild(spinner);
    imgWrap.appendChild(img);
    imgWrap.appendChild(errorCard);
  }

  body.appendChild(imgWrap);

  const hints = document.createElement('div');
  hints.className = 'agy-lightbox-hints';
  hints.textContent = isVideo
    ? translateOr('lightbox.hintClose', 'ESC to exit · click the backdrop to close')
    : translateOr('lightbox.hintZoom', 'ESC to exit · scroll to zoom · drag to pan · Ctrl/Cmd+C to copy');
  overlay.appendChild(hints);
  overlay.appendChild(body);

  overlay.onclick = (e) => {
    if (e.target === overlay || e.target === body) {
      closeLightbox();
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      closeLightbox();
      return;
    }
    if (!isVideo && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'c') {
      const selected = typeof window !== 'undefined' ? window.getSelection?.()?.toString() : '';
      if (!selected) {
        e.preventDefault();
        void handleCopyImage();
      }
    }
  };
  window.addEventListener('keydown', onKeyDown);

  // Drag and pan (only for images)
  body.onmousedown = (e) => {
    if (isVideo) return;
    isDraggingLightbox = true;
    dragStartX = e.clientX - lightboxTranslateX;
    dragStartY = e.clientY - lightboxTranslateY;
    body.classList.add('grabbing');
  };

  const onMouseMove = (e: MouseEvent) => {
    if (!isDraggingLightbox) return;
    lightboxTranslateX = e.clientX - dragStartX;
    lightboxTranslateY = e.clientY - dragStartY;
    updateTransform();
  };

  const onMouseUp = () => {
    if (isDraggingLightbox) {
      isDraggingLightbox = false;
      body.classList.remove('grabbing');
    }
  };

  window.addEventListener('mousemove', onMouseMove);
  window.addEventListener('mouseup', onMouseUp);
  activeLightboxCleanup = cleanupListeners;

  if (!isVideo) {
    body.onwheel = (e) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.15 : 0.87;
      lightboxScale = Math.max(0.2, Math.min(lightboxScale * factor, 5.0));
      updateTransform();
    };
  }

  document.body.appendChild(overlay);
  lightboxOverlay = overlay;
  requestAnimationFrame(() => overlay.classList.add('open'));
}

/** Close an open Lightbox immediately and release its overlay suspension (plugin dispose). */
export function closeActiveLightbox(): void {
  activeLightboxCleanup?.();
  activeLightboxCleanup = null;
  activeLightboxRelease?.();
  activeLightboxRelease = null;
  if (lightboxOverlay !== null) {
    lightboxOverlay.remove();
    lightboxOverlay = null;
  }
  currentLightboxImg = null;
}
