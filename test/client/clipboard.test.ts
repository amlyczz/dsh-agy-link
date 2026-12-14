import test from 'node:test';
import assert from 'node:assert/strict';
import { copyImageToClipboard } from '../../src/client/images/clipboard.ts';

interface MockClipboardItemLike {
  items: Record<string, Blob>;
}

function stubClipboardEnv(opts: {
  taintAtToBlob?: boolean;
  nullContext?: boolean;
  clipboardWriteError?: Error;
  fetchHandler?: (url: string) => Promise<{ ok: boolean; status: number; blob: () => Promise<Blob> }>;
}) {
  const prevNavigator = globalThis.navigator;
  const prevClipboardItem = globalThis.ClipboardItem;
  const prevDocument = globalThis.document;
  const prevFetch = globalThis.fetch;

  const writtenItems: MockClipboardItemLike[] = [];
  const canvasDims: Array<{ width: number; height: number }> = [];
  let writeCalls = 0;
  let fetchCalls = 0;
  let drawCalls = 0;
  let canvasCreates = 0;

  class MockClipboardItem {
    items: Record<string, Blob>;
    constructor(items: Record<string, Blob>) {
      this.items = items;
    }
  }

  Object.defineProperty(globalThis, 'ClipboardItem', { value: MockClipboardItem, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      clipboard: {
        write: async (items: MockClipboardItemLike[]) => {
          writeCalls++;
          if (opts.clipboardWriteError) throw opts.clipboardWriteError;
          writtenItems.push(...items);
        },
      },
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'document', {
    value: {
      createElement: (tag: string) => {
        if (tag !== 'canvas') return {};
        canvasCreates++;
        const canvas = {
          width: 0,
          height: 0,
          getContext: () => {
            if (opts.nullContext) return null;
            return {
              drawImage: (_src: unknown, _x: number, _y: number, w: number, h: number) => {
                drawCalls++;
                canvasDims.push({ width: w, height: h });
              },
            };
          },
          toBlob: (cb: (b: Blob | null) => void, mime: string) => {
            if (opts.taintAtToBlob) {
              throw new Error('SecurityError: The operation is insecure.');
            }
            cb(new Blob([`PNG_FROM_CANVAS:${canvas.width}x${canvas.height}`], { type: mime }));
          },
        };
        return canvas;
      },
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'fetch', {
    value: async (url: string) => {
      fetchCalls++;
      if (opts.fetchHandler) return opts.fetchHandler(url);
      return {
        ok: true,
        status: 200,
        blob: async () => new Blob(['PNG_FROM_FETCH'], { type: 'image/png' }),
      };
    },
    configurable: true,
    writable: true,
  });

  return {
    writtenItems,
    canvasDims,
    getWriteCalls: () => writeCalls,
    getFetchCalls: () => fetchCalls,
    getDrawCalls: () => drawCalls,
    getCanvasCreates: () => canvasCreates,
    restore: () => {
      Object.defineProperty(globalThis, 'navigator', { value: prevNavigator, configurable: true, writable: true });
      Object.defineProperty(globalThis, 'ClipboardItem', { value: prevClipboardItem, configurable: true, writable: true });
      Object.defineProperty(globalThis, 'document', { value: prevDocument, configurable: true, writable: true });
      Object.defineProperty(globalThis, 'fetch', { value: prevFetch, configurable: true, writable: true });
    },
  };
}

test('clipboard: fast-path awaits decode(), preserves dimensions, and writes canvas PNG with zero fetches', async () => {
  const env = stubClipboardEnv({});
  try {
    let resolveDecode!: () => void;
    const decodePromise = new Promise<void>((r) => { resolveDecode = r; });
    const mockImg = {
      complete: true,
      naturalWidth: 640,
      naturalHeight: 480,
      decode: () => decodePromise,
    } as unknown as HTMLImageElement;

    const copyPromise = copyImageToClipboard('/plugins/agy-link/media?path=a.png', mockImg);
    await Promise.resolve();
    assert.equal(env.getDrawCalls(), 0, 'must not drawImage before img.decode() resolves');
    assert.equal(env.getWriteCalls(), 0, 'must not write to clipboard while decode() is pending');

    resolveDecode();
    const res = await copyPromise;
    assert.equal(res.ok, true);
    assert.equal(env.getFetchCalls(), 0);
    assert.equal(env.getWriteCalls(), 1);
    assert.deepEqual(env.canvasDims, [{ width: 640, height: 480 }]);
    const writtenBlob = env.writtenItems[0]?.items['image/png'];
    assert.ok(writtenBlob);
    assert.equal(await writtenBlob.text(), 'PNG_FROM_CANVAS:640x480');
  } finally {
    env.restore();
  }
});

test('clipboard: oversized decoded images skip canvas allocation and fall back to raw PNG fetch', async () => {
  const env = stubClipboardEnv({});
  try {
    const mockImg = {
      complete: true,
      naturalWidth: 10_000,
      naturalHeight: 10_000,
      decode: () => Promise.resolve(),
    } as unknown as HTMLImageElement;

    const res = await copyImageToClipboard('/plugins/agy-link/media?path=huge.png', mockImg);
    assert.equal(res.ok, true);
    assert.equal(env.getCanvasCreates(), 0, 'must not allocate a 100MP canvas');
    assert.equal(env.getFetchCalls(), 1);
    assert.equal(env.getWriteCalls(), 1);
    assert.equal(await env.writtenItems[0]!.items['image/png']!.text(), 'PNG_FROM_FETCH');
  } finally {
    env.restore();
  }
});

test('clipboard: decode() rejection falls back cleanly to fetch', async () => {
  const env = stubClipboardEnv({});
  try {
    const mockImg = {
      complete: true,
      naturalWidth: 640,
      naturalHeight: 480,
      decode: () => Promise.reject(new Error('EncodingError: decode failed')),
    } as unknown as HTMLImageElement;

    const res = await copyImageToClipboard('/plugins/agy-link/media?path=a.png', mockImg);
    assert.equal(res.ok, true);
    assert.equal(env.getDrawCalls(), 0);
    assert.equal(env.getFetchCalls(), 1);
    assert.equal(env.getWriteCalls(), 1);
    assert.equal(await env.writtenItems[0]!.items['image/png']!.text(), 'PNG_FROM_FETCH');
  } finally {
    env.restore();
  }
});

test('clipboard: clipboard write failure propagates directly with one write and zero fetches', async () => {
  const env = stubClipboardEnv({
    clipboardWriteError: new Error('Document is not focused'),
  });
  try {
    const mockImg = {
      complete: true,
      naturalWidth: 320,
      naturalHeight: 240,
      decode: () => Promise.resolve(),
    } as unknown as HTMLImageElement;

    const res = await copyImageToClipboard('/plugins/agy-link/media?path=a.png', mockImg);
    assert.equal(res.ok, false);
    assert.equal(res.error, 'Document is not focused');
    assert.equal(env.getWriteCalls(), 1, 'must attempt clipboard.write only once');
    assert.equal(env.getFetchCalls(), 0, 'must never fall back to fetch on clipboard write error');
  } finally {
    env.restore();
  }
});

test('clipboard: incomplete image skips canvas and falls back to fetch', async () => {
  const env = stubClipboardEnv({});
  try {
    const incompleteImg = { complete: false, naturalWidth: 0, naturalHeight: 0 } as unknown as HTMLImageElement;
    const res = await copyImageToClipboard('/plugins/agy-link/media?path=loading.png', incompleteImg);
    assert.equal(res.ok, true);
    assert.equal(env.getCanvasCreates(), 0);
    assert.equal(env.getFetchCalls(), 1);
    assert.equal(await env.writtenItems[0]!.items['image/png']!.text(), 'PNG_FROM_FETCH');
  } finally {
    env.restore();
  }
});

test('clipboard: real taint thrown at canvas.toBlob falls back to fetch', async () => {
  const env = stubClipboardEnv({ taintAtToBlob: true });
  try {
    const mockImg = {
      complete: true,
      naturalWidth: 320,
      naturalHeight: 240,
      decode: () => Promise.resolve(),
    } as unknown as HTMLImageElement;
    const res = await copyImageToClipboard('https://cdn.example.com/photo.png', mockImg);
    assert.equal(res.ok, true);
    assert.equal(env.getDrawCalls(), 1, 'drawImage succeeds before toBlob throws SecurityError');
    assert.equal(env.getFetchCalls(), 1);
    assert.equal(env.getWriteCalls(), 1);
    assert.equal(await env.writtenItems[0]!.items['image/png']!.text(), 'PNG_FROM_FETCH');
  } finally {
    env.restore();
  }
});

test('clipboard: unavailable 2D context falls back to fetch', async () => {
  const env = stubClipboardEnv({ nullContext: true });
  try {
    const mockImg = {
      complete: true,
      naturalWidth: 200,
      naturalHeight: 100,
      decode: () => Promise.resolve(),
    } as unknown as HTMLImageElement;
    const res = await copyImageToClipboard('/plugins/agy-link/media?path=ctx.png', mockImg);
    assert.equal(res.ok, true);
    assert.equal(env.getFetchCalls(), 1);
    assert.equal(env.getWriteCalls(), 1);
    assert.equal(await env.writtenItems[0]!.items['image/png']!.text(), 'PNG_FROM_FETCH');
  } finally {
    env.restore();
  }
});
