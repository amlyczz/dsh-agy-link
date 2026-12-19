// Local audio link enhancer: opens in DSH's native right sidebar when available,
// lazily toggling a minimal inline <audio> fallback only when no sidebar exists.
import { translateOr } from '../i18n-bridge.ts';
import {
  buildMediaUrl,
  isMediaLinkEnhancementEnabled,
  openInSystem,
  probeMediaError,
  shouldUseBuiltInMediaOnly,
  triggerBrowserDownload,
} from './media.ts';
import { openLightboxSidebar, showToast } from './lightbox.ts';
import { normalizeLocalPath, replaceGlobeWithNativeFileIcon } from './native-bridge.ts';

function toggleFallbackAudioCard(link: HTMLAnchorElement, pathToUse: string, mediaUrl: string, fileName: string): void {
  const next = link.nextElementSibling as HTMLElement | null;
  if (next && next.classList.contains('agy-audio-card')) {
    next.style.display = next.style.display === 'none' ? 'flex' : 'none';
    return;
  }

  const card = document.createElement('div');
  card.className = 'agy-audio-card';

  const header = document.createElement('div');
  header.className = 'agy-audio-card-head';

  const title = document.createElement('span');
  title.className = 'agy-audio-card-title';
  title.textContent = fileName;
  title.title = pathToUse;

  const actions = document.createElement('div');
  actions.className = 'agy-audio-card-actions';

  const downloadBtn = document.createElement('button');
  downloadBtn.type = 'button';
  downloadBtn.className = 'agy-audio-card-btn';
  downloadBtn.dataset.agyAction = 'download';
  downloadBtn.textContent = translateOr('audio.downloadBtn', 'Download');
  downloadBtn.onclick = (e) => {
    if (!isMediaLinkEnhancementEnabled()) return;
    e.stopPropagation();
    triggerBrowserDownload(pathToUse, fileName);
  };
  actions.appendChild(downloadBtn);

  if (!shouldUseBuiltInMediaOnly()) {
    const revealBtn = document.createElement('button');
    revealBtn.type = 'button';
    revealBtn.className = 'agy-audio-card-open';
    revealBtn.dataset.agyAction = 'open';
    revealBtn.textContent = translateOr('audio.openBtn', 'Open');
    revealBtn.onclick = (e) => {
      if (!isMediaLinkEnhancementEnabled()) return;
      e.stopPropagation();
      openInSystem(pathToUse, true).then((res) => {
        if (!res.ok) {
          showToast(translateOr('file.openFailed', 'Could not open: {error}', {
            error: res.error || translateOr('file.notFound', 'file not found'),
          }));
        }
      });
    };
    actions.appendChild(revealBtn);
  }

  header.appendChild(title);
  header.appendChild(actions);

  const audio = document.createElement('audio');
  audio.className = 'agy-audio-player';
  audio.controls = true;
  audio.preload = 'metadata';
  audio.src = mediaUrl;

  const errEl = document.createElement('div');
  errEl.className = 'agy-audio-card-err';
  errEl.style.display = 'none';

  audio.onerror = () => {
    errEl.style.display = 'block';
    errEl.textContent = translateOr('lightbox.unavailableTitle', 'Preview unavailable');
    void probeMediaError(mediaUrl).then((reason) => {
      if (card.isConnected) errEl.textContent = reason;
    });
  };
  audio.onloadedmetadata = () => {
    errEl.style.display = 'none';
  };

  card.appendChild(header);
  card.appendChild(audio);
  card.appendChild(errEl);
  link.insertAdjacentElement('afterend', card);
}

export function enhanceAudioLink(link: HTMLAnchorElement, rawHref: string, resolvedHref: string): void {
  if (link.dataset.agyAudioEnhanced === 'true') return;
  link.dataset.agyAudioEnhanced = 'true';
  const pathToUse = rawHref.startsWith('file://')
    ? rawHref
    : (resolvedHref.startsWith('file://') ? resolvedHref : (rawHref || resolvedHref));
  const mediaUrl = buildMediaUrl(pathToUse);
  const fileName = (pathToUse.split(/[/\\]/).pop() || link.textContent || 'Audio').trim();

  replaceGlobeWithNativeFileIcon(link, normalizeLocalPath(pathToUse));

  link.addEventListener('click', (e) => {
    if (!isMediaLinkEnhancementEnabled()) return;
    e.preventDefault();
    e.stopPropagation();
    if (openLightboxSidebar(pathToUse)) return;
    toggleFallbackAudioCard(link, pathToUse, mediaUrl, fileName);
  });
}
