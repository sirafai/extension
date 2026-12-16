import { test, expect, describe } from 'bun:test';
import type { RawBookmark } from '@siraf/contracts';
import { rawCapture, type CaptureItem } from '../lib/raw-capture';
import type { QueueStore } from '../lib/offline-queue';

import {
  runPeriodicCheck,
  isPeriodicEnabled,
  setPeriodicEnabled,
  isPeriodicAvailable,
  markIngested,
  acquireViaReplay,
} from '../lib/periodic-check';
import type { ReplayDeps, ReplayOutcome } from '../lib/replay';

// Periodic Check brain (S8.2, ADR-0015/0035): the schedule gate + acquisition
// orchestration. Chrome-free — clock, store, probe, session check, acquire, and
// forward are injected, so every run/skip path is tested with fakes (no browser,
// no tab, no network). Mirrors chrome-realtime.ts / delivery.ts.

function memStore(): QueueStore {
  const map = new Map<string, unknown>();
  return {
    get: async <T>(key: string) => map.get(key) as T | undefined,
    set: async (key: string, value: unknown) => void map.set(key, value),
  };
}

interface Over {
  enabled?: boolean;
  appReachable?: boolean;
  sessionLive?: boolean;
  lastCheckAt?: number;
  now?: number;
  intervalMs?: number;
  items?: RawBookmark[];
}

function setup(over: Over = {}) {
  const forwarded: CaptureItem[][] = [];
  const calls = { probe: 0, session: 0, acquire: 0 };
  let savedLast: number | undefined;
  const deps = {
    now: () => over.now ?? 1000,
    intervalMs: over.intervalMs ?? 100,
    isEnabled: async () => over.enabled ?? true,
    probeAppReachable: async () => {
      calls.probe += 1;
      return over.appReachable ?? true;
    },
    isSessionLive: async () => {
      calls.session += 1;
      return over.sessionLive ?? true;
    },
    getLastCheckAt: async () => over.lastCheckAt,
    setLastCheckAt: async (t: number) => void (savedLast = t),
    acquire: async () => {
      calls.acquire += 1;
      return over.items ?? [{ platform: 'x' as const, sourceId: 'a' }];
    },
    forward: (items: CaptureItem[]) => {
      forwarded.push(items);
      return { sent: items.length, ok: true };
    },
  };
  return { deps, forwarded, calls, savedLast: () => savedLast };
}

describe('runPeriodicCheck', () => {
  test('all gates clear → acquires, forwards, records the check time', async () => {
    const { deps, forwarded, savedLast } = setup();
    const result = await runPeriodicCheck(deps);
    expect(result).toEqual({ ran: true, count: 1 });
    expect(forwarded).toEqual([[{ platform: 'x', sourceId: 'a' }]]);
    expect(savedLast()).toBe(1000);
  });

  test('disabled → skips without probing, acquiring, or forwarding', async () => {
    const { deps, forwarded, calls, savedLast } = setup({ enabled: false });
    expect(await runPeriodicCheck(deps)).toEqual({ ran: false, reason: 'disabled' });
    expect(forwarded).toHaveLength(0);
    expect(calls.probe).toBe(0); // cheap gate short-circuits before any I/O
    expect(calls.acquire).toBe(0);
    expect(savedLast()).toBeUndefined(); // a skip never advances the clock
  });

  test('interval not elapsed → skips as too_soon, no probe', async () => {
    const { deps, calls, savedLast } = setup({ lastCheckAt: 950, now: 1000, intervalMs: 100 });
    expect(await runPeriodicCheck(deps)).toEqual({ ran: false, reason: 'too_soon' });
    expect(calls.probe).toBe(0);
    expect(savedLast()).toBeUndefined();
  });

  test('interval elapsed → runs', async () => {
    const { deps } = setup({ lastCheckAt: 800, now: 1000, intervalMs: 100 });
    expect(await runPeriodicCheck(deps)).toEqual({ ran: true, count: 1 });
  });

  test('app unreachable → skips, never checks the session or acquires', async () => {
    const { deps, forwarded, calls, savedLast } = setup({ appReachable: false });
    expect(await runPeriodicCheck(deps)).toEqual({ ran: false, reason: 'app_unreachable' });
    expect(calls.session).toBe(0); // ordered after the app probe
    expect(calls.acquire).toBe(0);
    expect(forwarded).toHaveLength(0);
    expect(savedLast()).toBeUndefined();
  });

  test('signed out → skips, never acquires', async () => {
    const { deps, forwarded, calls, savedLast } = setup({ sessionLive: false });
    expect(await runPeriodicCheck(deps)).toEqual({ ran: false, reason: 'signed_out' });
    expect(calls.acquire).toBe(0);
    expect(forwarded).toHaveLength(0);
    expect(savedLast()).toBeUndefined();
  });

  test('an empty newest page still counts as a completed run (advances the clock)', async () => {
    const { deps, forwarded, savedLast } = setup({ items: [] });
    expect(await runPeriodicCheck(deps)).toEqual({ ran: true, count: 0 });
    expect(forwarded).toEqual([[]]);
    expect(savedLast()).toBe(1000);
  });
});

describe('opt-in + first-ingest reveal (per platform)', () => {
  test('defaults: disabled and unavailable until the first ingest', async () => {
    const store = memStore();
    expect(await isPeriodicEnabled(store, 'x')).toBe(false);
    expect(await isPeriodicAvailable(store, 'x')).toBe(false); // toggle hidden
  });

  test('markIngested reveals the toggle for that platform', async () => {
    const store = memStore();
    await markIngested(store, 'x');
    expect(await isPeriodicAvailable(store, 'x')).toBe(true);
    expect(await isPeriodicEnabled(store, 'x')).toBe(false); // revealed but still off
  });

  test('setPeriodicEnabled persists the opt-in', async () => {
    const store = memStore();
    await setPeriodicEnabled(store, 'x', true);
    expect(await isPeriodicEnabled(store, 'x')).toBe(true);
    await setPeriodicEnabled(store, 'x', false);
    expect(await isPeriodicEnabled(store, 'x')).toBe(false);
  });

  test('state is per platform — enabling one never touches another', async () => {
    const store = memStore();
    await setPeriodicEnabled(store, 'x', true);
    await markIngested(store, 'x');
    expect(await isPeriodicEnabled(store, 'reddit')).toBe(false);
    expect(await isPeriodicAvailable(store, 'reddit')).toBe(false);
  });
});

describe('acquireViaReplay (experimental build)', () => {
  const template = { url: 'https://x.com/i/api/graphql/Bookmarks', headers: {} };

  test('no captured template yet → returns [] without calling runReplay', async () => {
    let called = false;
    const runReplay = async (): Promise<ReplayOutcome> => {
      called = true;
      return { imported: 0, reason: 'bottom' };
    };
    const items = await acquireViaReplay({ template: null, cap: 50, runReplay, keepAlive: () => {} });
    expect(items).toEqual([]);
    expect(called).toBe(false); // can't replay without a template — no-op
  });

  // Raw pages (ADR-0061): the app reads the posts out of them.
  const pageA = rawCapture('x.response', { a: 1 }, { op: 'Bookmarks', context: { only: ['a'] }, capturedAt: 1 });
  const pageB = rawCapture('x.response', { b: 1 }, { op: 'Bookmarks', context: { only: ['b'] }, capturedAt: 2 });

  test('collects the pages runReplay forwards, capped by the target', async () => {
    let seenTarget: number | 'all' | undefined;
    const runReplay = async (deps: ReplayDeps): Promise<ReplayOutcome> => {
      seenTarget = deps.target;
      deps.forward([pageA]);
      deps.forward([pageB]);
      return { imported: 2, reason: 'limit' };
    };
    const items = await acquireViaReplay({ template, cap: 50, runReplay, keepAlive: () => {} });
    expect(items).toEqual([pageA, pageB]);
    expect(seenTarget).toBe(50); // the depth cap is passed as runReplay's target
  });

  test('threads a caller-provided shouldStop through to runReplay', async () => {
    let seenStop: (() => boolean) | undefined;
    const runReplay = async (deps: ReplayDeps): Promise<ReplayOutcome> => {
      seenStop = deps.shouldStop;
      return { imported: 0, reason: 'canceled' };
    };
    await acquireViaReplay({ template, cap: 50, runReplay, keepAlive: () => {}, shouldStop: () => true });
    expect(seenStop?.()).toBe(true); // the SW passes replayCanceled so Cancel stops it
  });
});
