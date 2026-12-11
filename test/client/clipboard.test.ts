import test from 'node:test';
import assert from 'node:assert/strict';
import { copyImageToClipboard } from '../../src/client/images/clipboard.ts';

function stubClipboardEnv(opts: {
  taintedCanvas?: boolean;
  fetchHandler?: (url: string) => Promise<{ ok: boolean; status: number; blob: () => Promise<Blob> }>;
}) {
  const prevNavigator = globalThis.navigator;
  const prevClipboardItem = globalThis.ClipboardItem;
  const prevDocument = globalThis.document;
  const prevFetch = globalThis.fetch;

  const writtenItems: unknown[] = [];
  let fetchCalls = 0;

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
        write: async (items: unknown[]) => {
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
        return {
          width: 0,
          height: 0,
          getContext: () => ({
            drawImage: () => {
              if (opts.taintedCanvas) throw new Error('SecurityError: tainted canvas');
            },
          }),
          toBlob: (cb: (b: Blob | null) => void, mime: string) => {
            if (opts.taintedCanvas) {
              cb(null);
              return;
            }
            cb(new Blob(['PNG_FROM_CANVAS'], { type: mime }));
          },
        };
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
    getFetchCalls: () => fetchCalls,
    restore: () => {
      Object.defineProperty(globalThis, 'navigator', { value: prevNavigator, configurable: true, writable: true });
      Object.defineProperty(globalThis, 'ClipboardItem', { value: prevClipboardItem, configurable: true, writable: true });
      Object.defineProperty(globalThis, 'document', { value: prevDocument, configurable: true, writable: true });
      Object.defineProperty(globalThis, 'fetch', { value: prevFetch, configurable: true, writable: true });
    },
  };
}

test('clipboard: fast-path copies decoded same-origin <img> via Canvas with zero fetch calls', async () => {
  const env = stubClipboardEnv({});
  try {
    const mockImg = { complete: true, naturalWidth: 640, naturalHeight: 480 } as unknown as HTMLImageElement;
    const res = await copyImageToClipboard('/plugins/agy-link/media?path=a.png', mockImg);
    assert.equal(res.ok, true);
    assert.equal(env.getFetchCalls(), 0, 'decoded same-origin <img> must not trigger a second fetch');
    assert.equal(env.writtenItems.length, 1);
  } finally {
    env.restore();
  }
});

test('clipboard: falls back to fetch when <img> is tainted or incomplete', async () => {
  const env = stubClipboardEnv({ taintedCanvas: true });
  try {
    const mockImg = { complete: true, naturalWidth: 320, naturalHeight: 240 } as unknown as HTMLImageElement;
    const res = await copyImageToClipboard('https://cdn.example.com/photo.png', mockImg);
    assert.equal(res.ok, true);
    assert.equal(env.getFetchCalls(), 1, 'tainted cross-origin <img> must fall back to fetch');
    assert.equal(env.writtenItems.length, 1);
  } finally {
    env.restore();
  }
});
