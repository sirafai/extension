import { test, expect, describe } from 'bun:test';
import type { BookmarkNode } from '../lib/chrome-map';
import type { RawBookmark } from '@siraf/contracts';

import { runChromeImport } from '../lib/chrome-import';

// The Batch Import brain (ADR-0037): chrome-free, injected deps, tested with fakes
// — mirroring how `Delivery` is unit-tested. The `chrome.bookmarks.getTree()` +
// port binding stays a thin shim in the background entrypoint.

/** A minimal one-container tree with the given leaves in a user folder. */
function treeWith(...leaves: Array<{ id: string; title: string; url: string }>): BookmarkNode[] {
  return [
    {
      id: '0',
      title: '',
      children: [
        {
          id: '1',
          parentId: '0',
          title: 'Bookmarks Bar',
          children: [
            {
              id: '10',
              parentId: '1',
              title: 'Design',
              children: leaves.map((l) => ({ id: l.id, parentId: '10', title: l.title, url: l.url, dateAdded: Date.UTC(2026, 0, 2) })),
            },
          ],
        },
      ],
    },
  ];
}

function setup(over: { open?: boolean; tree?: BookmarkNode[]; sent?: number; deliverOk?: boolean } = {}) {
  const delivered: RawBookmark[][] = [];
  let getTreeCalls = 0;
  const result = runChromeImport({
    isAppOpen: async () => over.open ?? true,
    getTree: async () => {
      getTreeCalls += 1;
      return over.tree ?? treeWith({ id: '100', title: 'Figma', url: 'https://figma.com' });
    },
    deliver: (items: RawBookmark[]) => {
      delivered.push(items);
      return { sent: over.sent ?? items.length, ok: over.deliverOk ?? true };
    },
  });
  return { result, delivered, getTreeCalls: () => getTreeCalls };
}

describe('runChromeImport', () => {
  test('with the app open: maps the tree, delivers the items, reports the count', async () => {
    const { result, delivered } = setup({
      open: true,
      tree: treeWith(
        { id: '100', title: 'Figma', url: 'https://figma.com' },
        { id: '101', title: 'Linear', url: 'https://linear.app' },
      ),
    });
    const outcome = await result;
    expect(outcome).toEqual({ ok: true, imported: 2 });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.map((b) => b.url)).toEqual(['https://figma.com', 'https://linear.app']);
    expect(delivered[0]?.[0]).toMatchObject({ platform: 'chrome', folder: 'Design' });
  });

  test('with the app closed: imports nothing, never reads the tree or delivers', async () => {
    const { result, delivered, getTreeCalls } = setup({ open: false });
    const outcome = await result;
    // Carries WHY, so the popup stops answering every refusal with "Open Siraf
    // first" — which is the wrong cause when Siraf is open and simply busy.
    expect(outcome).toEqual({ ok: false, imported: 0, reason: 'app-closed' });
    expect(delivered).toHaveLength(0);
    expect(getTreeCalls()).toBe(0);
  });

  // The app-open check is a PRECONDITION, not a guarantee: the native port can
  // die in the gap between the probe and the post. Before `deliverDirect`
  // reported what it sent, the count came from the mapped array, so this case
  // told the reader "Imported 2" for items that reached nobody.
  test('a port that dies after the probe reports what actually landed, not what was mapped', async () => {
    const { result } = setup({
      tree: treeWith(
        { id: '100', title: 'Figma', url: 'https://figma.com' },
        { id: '101', title: 'Linear', url: 'https://linear.app' },
      ),
      sent: 0,
      deliverOk: false,
    });
    expect(await result).toEqual({ ok: false, imported: 0 });
  });

  test('a partial send is reported honestly', async () => {
    const { result } = setup({
      tree: treeWith(
        { id: '100', title: 'Figma', url: 'https://figma.com' },
        { id: '101', title: 'Linear', url: 'https://linear.app' },
      ),
      sent: 1,
      deliverOk: false,
    });
    expect(await result).toEqual({ ok: false, imported: 1 });
  });
});
