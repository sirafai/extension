import { test, expect, describe } from 'bun:test';
import type { BookmarkNode } from '../lib/chrome-map';
import type { RawBookmark } from '@siraf/contracts';
import type { QueueStore } from '../lib/offline-queue';

import {
  handleCreated,
  handleImportEnded,
  isRealtimeEnabled,
  setRealtimeEnabled,
} from '../lib/chrome-realtime';

// Real-time Capture brain (ADR-0037): opt-in gating + onCreated → durable delivery
// + the onImportEnded nudge. Chrome-free, injected deps, tested with fakes.

function memStore(): QueueStore {
  const map = new Map<string, unknown>();
  return {
    get: async <T>(key: string) => map.get(key) as T | undefined,
    set: async (key: string, value: unknown) => void map.set(key, value),
  };
}

const ADDED = Date.UTC(2026, 0, 2);
const bookmarkLeaf = (url: string, parentId = '10'): BookmarkNode => ({ id: '100', parentId, title: 'B', url, dateAdded: ADDED });
const userFolder = (id = '10', parentId = '1'): BookmarkNode => ({ id, parentId, title: 'Design' });
const containerNode = (id = '1'): BookmarkNode => ({ id, parentId: '0', title: 'Bookmarks Bar' });

function createdSetup(over: { enabled?: boolean; parent?: BookmarkNode | undefined } = {}) {
  const delivered: RawBookmark[][] = [];
  let getParentCalls = 0;
  const run = (node: BookmarkNode) =>
    handleCreated(node, {
      isEnabled: async () => over.enabled ?? true,
      getParent: async () => {
        getParentCalls += 1;
        return 'parent' in over ? over.parent : userFolder();
      },
      deliver: (items) => void delivered.push(items),
    });
  return { run, delivered, getParentCalls: () => getParentCalls };
}

describe('handleCreated', () => {
  test('enabled + a leaf in a user folder → delivers one RawBookmark with the folder tag', async () => {
    const { run, delivered } = createdSetup({ enabled: true, parent: userFolder() });
    expect(await run(bookmarkLeaf('https://figma.com'))).toBe(true);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.[0]).toMatchObject({ platform: 'chrome', url: 'https://figma.com', folder: 'Design' });
  });

  test('disabled → delivers nothing and never even reads the parent', async () => {
    const { run, delivered, getParentCalls } = createdSetup({ enabled: false });
    expect(await run(bookmarkLeaf('https://figma.com'))).toBe(false);
    expect(delivered).toHaveLength(0);
    expect(getParentCalls()).toBe(0);
  });

  test('enabled + a folder was created (no url) → nothing delivered', async () => {
    const { run, delivered } = createdSetup({ enabled: true });
    const folderNode: BookmarkNode = { id: '10', parentId: '1', title: 'New Folder' };
    expect(await run(folderNode)).toBe(false);
    expect(delivered).toHaveLength(0);
  });

  test('enabled + a leaf directly in a container → delivered without a folder tag', async () => {
    const { run, delivered } = createdSetup({ enabled: true, parent: containerNode() });
    await run(bookmarkLeaf('https://loose.example', '1'));
    expect(delivered[0]?.[0]?.folder).toBeUndefined();
  });
});

describe('the opt-in flag', () => {
  test('defaults off', async () => {
    expect(await isRealtimeEnabled(memStore())).toBe(false);
  });

  test('round-trips through storage', async () => {
    const store = memStore();
    await setRealtimeEnabled(store, true);
    expect(await isRealtimeEnabled(store)).toBe(true);
    await setRealtimeEnabled(store, false);
    expect(await isRealtimeEnabled(store)).toBe(false);
  });
});

describe('handleImportEnded', () => {
  // `notify` takes no text: the wording belongs to the entrypoint's catalog, in
  // the reader's language. This module used to hold the one user-visible English
  // string in the extension that never reached `i18n`.
  test('enabled → notifies to run Batch Import', async () => {
    let nudges = 0;
    expect(
      await handleImportEnded({
        isEnabled: async () => true,
        notify: () => {
          nudges += 1;
        },
      }),
    ).toBe(true);
    expect(nudges).toBe(1);
  });

  test('disabled → says nothing', async () => {
    let nudges = 0;
    expect(
      await handleImportEnded({
        isEnabled: async () => false,
        notify: () => {
          nudges += 1;
        },
      }),
    ).toBe(false);
    expect(nudges).toBe(0);
  });
});
