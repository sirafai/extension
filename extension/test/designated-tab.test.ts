import { test, expect, describe } from 'bun:test';
import type { RawBookmark } from '@siraf/contracts';

import { TabDriver } from '../lib/designated-tab';
import type { TabDriverDeps } from '../lib/designated-tab';

// The tabs Siraf opens and drives. This lifecycle used to live in the service
// worker's closure as two mutable records, two `chrome.tabs.onRemoved` listeners
// and a bare `setTimeout` — so none of it could be tested, including the deadline
// that a dying MV3 worker could silently swallow.

const bm = (id: string): RawBookmark => ({ platform: 'x', sourceId: id });

/** A fake browser: records opens/closes and lets the test fire timers by hand. */
function fakeBrowser(over: { tabId?: number | null } = {}) {
  const opened: Array<{ url: string; active: boolean }> = [];
  const removed: number[] = [];
  const timers: Array<{ ms: number; fn: () => void; canceled: boolean }> = [];
  let keepAlives = 0;
  let nextId = 1;

  const deps: TabDriverDeps = {
    create: async (url, active) => {
      opened.push({ url, active });
      return over.tabId === undefined ? nextId++ : over.tabId;
    },
    remove: (tabId) => removed.push(tabId),
    schedule: (ms, fn) => {
      const timer = { ms, fn, canceled: false };
      timers.push(timer);
      return () => {
        timer.canceled = true;
      };
    },
    keepAlive: () => {
      keepAlives += 1;
    },
    keepAliveEveryMs: 20_000,
  };

  return {
    deps,
    opened,
    removed,
    timers,
    keepAlives: () => keepAlives,
    /** Fire the newest live timer scheduled for `ms`. */
    fire(ms: number) {
      const timer = [...timers].reverse().find((entry) => entry.ms === ms && !entry.canceled);
      timer?.fn();
    },
    live: () => timers.filter((entry) => !entry.canceled).length,
  };
}

describe('TabDriver — roles', () => {
  test('a tab Siraf did not open has no role', async () => {
    const browser = fakeBrowser();
    const driver = new TabDriver<RawBookmark[]>(browser.deps);
    expect(driver.roleOf(99)).toBeNull();
    expect(driver.roleOf(undefined)).toBeNull();
  });

  test('a bound tab is the backfill driver until it is unbound', async () => {
    const browser = fakeBrowser();
    const driver = new TabDriver<RawBookmark[]>(browser.deps);
    const tabId = await driver.bind('https://x.com/i/bookmarks');
    expect(tabId).toBe(1);
    expect(browser.opened[0]).toEqual({ url: 'https://x.com/i/bookmarks', active: true });
    expect(driver.roleOf(1)).toBe('backfill');
    driver.unbind();
    expect(driver.roleOf(1)).toBeNull();
  });

  test('a browser that hands back no tab id binds nothing', async () => {
    const browser = fakeBrowser({ tabId: null });
    const driver = new TabDriver<RawBookmark[]>(browser.deps);
    expect(await driver.bind('https://x.com/i/bookmarks')).toBeNull();
    expect(driver.boundTabId()).toBeNull();
  });
});

describe('TabDriver — acquisition', () => {
  test('opens a BACKGROUND tab, resolves with what it reports, and closes it', async () => {
    const browser = fakeBrowser();
    const driver = new TabDriver<RawBookmark[]>(browser.deps);
    const pending = driver.acquire({
      url: 'https://x.com/i/bookmarks',
      active: false,
      timeoutMs: 30_000,
      empty: [],
    });
    await Promise.resolve();
    expect(browser.opened[0]).toEqual({ url: 'https://x.com/i/bookmarks', active: false });
    expect(driver.roleOf(1)).toBe('periodic');

    expect(driver.report(1, [bm('a')])).toBe(true);
    expect(await pending).toEqual([bm('a')]);
    expect(browser.removed).toEqual([1]); // self-closing, as ADR-0015 promises
    expect(driver.roleOf(1)).toBeNull();
  });

  test('a report from another tab is ignored', async () => {
    const browser = fakeBrowser();
    const driver = new TabDriver<RawBookmark[]>(browser.deps);
    const pending = driver.acquire({ url: 'u', active: false, timeoutMs: 30_000, empty: [] });
    await Promise.resolve();
    expect(driver.report(77, [bm('nope')])).toBe(false);
    driver.report(1, [bm('a')]);
    expect(await pending).toEqual([bm('a')]);
  });

  test('only one acquisition at a time', async () => {
    const browser = fakeBrowser();
    const driver = new TabDriver<RawBookmark[]>(browser.deps);
    const first = driver.acquire({ url: 'u', active: false, timeoutMs: 30_000, empty: [] });
    await Promise.resolve();
    expect(driver.acquiring).toBe(true);
    expect(await driver.acquire({ url: 'u', active: false, timeoutMs: 30_000, empty: [] })).toEqual([]);
    expect(browser.opened).toHaveLength(1); // never opened a second tab
    driver.report(1, []);
    await first;
  });

  test('the deadline resolves empty and still closes the tab', async () => {
    const browser = fakeBrowser();
    const driver = new TabDriver<RawBookmark[]>(browser.deps);
    const pending = driver.acquire({ url: 'u', active: false, timeoutMs: 30_000, empty: [] });
    await Promise.resolve();
    browser.fire(30_000);
    expect(await pending).toEqual([]);
    expect(browser.removed).toEqual([1]); // the leak the old setTimeout version could produce
  });

  test('a tab closed before it reports resolves empty, and is not closed twice', async () => {
    const browser = fakeBrowser();
    const driver = new TabDriver<RawBookmark[]>(browser.deps);
    const pending = driver.acquire({ url: 'u', active: false, timeoutMs: 30_000, empty: [] });
    await Promise.resolve();
    expect(driver.closed(1, [])).toEqual({ was: 'periodic' });
    expect(await pending).toEqual([]);
    expect(browser.removed).toEqual([]); // already gone — nothing to remove
  });

  test('resolves exactly once, whichever path gets there first', async () => {
    const browser = fakeBrowser();
    const driver = new TabDriver<RawBookmark[]>(browser.deps);
    const pending = driver.acquire({ url: 'u', active: false, timeoutMs: 30_000, empty: [] });
    await Promise.resolve();

    driver.report(1, [bm('a')]);
    browser.fire(30_000); // late deadline — must not re-settle
    driver.closed(1, []); // late close — must not re-settle
    expect(await pending).toEqual([bm('a')]);
    expect(browser.removed).toEqual([1]); // closed once, not three times
  });

  test('every timer is cancelled when the acquisition settles', async () => {
    const browser = fakeBrowser();
    const driver = new TabDriver<RawBookmark[]>(browser.deps);
    const pending = driver.acquire({ url: 'u', active: false, timeoutMs: 30_000, empty: [] });
    await Promise.resolve();
    expect(browser.live()).toBe(2); // the deadline + the keep-alive heartbeat
    driver.report(1, []);
    await pending;
    expect(browser.live()).toBe(0);
  });
});

describe('TabDriver — the MV3 deadline', () => {
  // A pending `setTimeout` does not keep an MV3 service worker alive. The old
  // 30s periodic-tab timeout sat exactly on Chrome's idle-kill deadline, and in
  // the signed-out case it was written for the tab sends NO message at all — so
  // nothing reset the idle timer and the worker could die first, leaving the
  // promise unsettled and the background tab open. Waiting is now an activity.
  test('pings the browser while waiting, so the worker outlives the deadline', async () => {
    const browser = fakeBrowser();
    const driver = new TabDriver<RawBookmark[]>(browser.deps);
    const pending = driver.acquire({ url: 'u', active: false, timeoutMs: 30_000, empty: [] });
    await Promise.resolve();
    expect(browser.keepAlives()).toBe(0);

    browser.fire(20_000);
    expect(browser.keepAlives()).toBe(1);
    browser.fire(20_000);
    expect(browser.keepAlives()).toBe(2); // and it re-arms itself

    driver.report(1, []);
    await pending;
    browser.fire(20_000);
    expect(browser.keepAlives()).toBe(2); // stopped once settled
  });

  test('works without a keepAlive binding', async () => {
    const browser = fakeBrowser();
    const driver = new TabDriver<RawBookmark[]>({ ...browser.deps, keepAlive: undefined });
    const pending = driver.acquire({ url: 'u', active: false, timeoutMs: 30_000, empty: [] });
    await Promise.resolve();
    driver.report(1, [bm('a')]);
    expect(await pending).toEqual([bm('a')]);
  });
});

describe('TabDriver — closed()', () => {
  test('reports which role the closed tab held', async () => {
    const browser = fakeBrowser();
    const driver = new TabDriver<RawBookmark[]>(browser.deps);
    await driver.bind('u');
    expect(driver.closed(1, [])).toEqual({ was: 'backfill' });
    expect(driver.closed(1, [])).toEqual({ was: null }); // already released
    expect(driver.closed(404, [])).toEqual({ was: null });
  });
});
