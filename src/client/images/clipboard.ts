// Clipboard image writer for the media lightbox.
// Chromium / Electron's Async Clipboard API accepts `image/png` reliably on
// write, while rejecting `image/webp`, `image/jpeg`, `image/svg+xml`, etc.
// When a decoded same-origin `<img>` is already available in the lightbox, the
// fast path rasterizes its decoded pixels onto an offscreen canvas (re-encoding
// pixels as `image/png`, which intentionally drops ancillary PNG metadata chunks
// in exchange for zero redundant network/IPC fetch). If no ready `<img>` is
// available or canvas rasterization fails (e.g. pending/failed decode, tainted
// cross-origin image, unavailable 2D context), we fall back to `fetch(src)`
// where raw `image/png` payloads pass through untouched.

export interface CopyImageResult {
  ok: boolean;
  error?: string;
}

// A canvas stores at least 4 bytes per pixel before PNG encoding. Keep the
// lightbox copy path bounded; oversized PNGs fall back to their raw payload.
const MAX_RASTER_PIXELS = 32 * 1024 * 1024

function canvasToPngBlob(source: CanvasImageSource, width: number, height: number): Promise<Blob> {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0 || width * height > MAX_RASTER_PIXELS) {
    return Promise.reject(new Error('Image too large to rasterize'));
  }
  if (typeof document === 'undefined') {
    return Promise.reject(new Error('Document unavailable'));
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return Promise.reject(new Error('Canvas 2D context unavailable'));
  ctx.drawImage(source, 0, 0, width, height);
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((out) => {
      if (out) resolve(out);
      else reject(new Error('PNG encoding failed'));
    }, 'image/png');
  });
}

/**
 * Attempt to rasterize a loaded `<img>` into a PNG Blob after ensuring
 * asynchronous decoding has settled (`imgEl.decode()`).
 * Returns `null` on any decode/canvas/taint conversion failure so callers can
 * fall back cleanly without conflating conversion failures with clipboard write errors.
 */
async function tryRasterizeImgElement(imgEl?: HTMLImageElement | null): Promise<Blob | null> {
  if (!imgEl || !imgEl.complete || imgEl.naturalWidth <= 0 || imgEl.naturalHeight <= 0) {
    return null;
  }
  try {
    if (typeof imgEl.decode === 'function') {
      await imgEl.decode();
    }
    if (imgEl.naturalWidth <= 0 || imgEl.naturalHeight <= 0) {
      return null;
    }
    return await canvasToPngBlob(imgEl, imgEl.naturalWidth, imgEl.naturalHeight);
  } catch {
    return null;
  }
}

async function rasterizeBlobToPng(blob: Blob, imgEl?: HTMLImageElement | null): Promise<Blob> {
  const fromImg = await tryRasterizeImgElement(imgEl);
  if (fromImg) return fromImg;
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(blob);
    try {
      return await canvasToPngBlob(bitmap, bitmap.width, bitmap.height);
    } finally {
      bitmap.close?.();
    }
  }
  if (typeof Image === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    throw new Error('Image decoding unavailable');
  }
  const objectUrl = URL.createObjectURL(blob);
  try {
    const decoded = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Image decode failed'));
      el.src = objectUrl;
    });
    const w = decoded.naturalWidth || decoded.width;
    const h = decoded.naturalHeight || decoded.height;
    if (w <= 0 || h <= 0) throw new Error('Empty image dimensions');
    return await canvasToPngBlob(decoded, w, h);
  } finally {
    URL.revokeObjectURL?.(objectUrl);
  }
}

/**
 * Copy an image URL (same-origin media route or remote) to the OS clipboard as
 * `image/png`. Never throws; returns `{ ok, error }` for toast feedback.
 *
 * Fast path: awaits `imgEl.decode()` and re-encodes via offscreen canvas (note:
 * canvas re-encoding drops original PNG ancillary metadata). Only conversion
 * failures fall back to `fetch(src)`; clipboard write errors propagate directly.
 */
export async function copyImageToClipboard(
  src: string,
  imgEl?: HTMLImageElement | null,
): Promise<CopyImageResult> {
  if (
    typeof navigator === 'undefined'
    || typeof navigator.clipboard?.write !== 'function'
    || typeof ClipboardItem === 'undefined'
  ) {
    return { ok: false, error: 'Clipboard image API unavailable' };
  }

  let pngBlob = await tryRasterizeImgElement(imgEl);
  if (!pngBlob) {
    try {
      const res = await fetch(src);
      if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
      const rawBlob = await res.blob();
      const mime = (rawBlob.type || '').toLowerCase();
      pngBlob = mime === 'image/png' ? rawBlob : await rasterizeBlobToPng(rawBlob, imgEl);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
