// Periodic Check brain (S8.2, ADR-0015 / ADR-0035): the scheduled, opt-in
// multi-device catch-up. Chrome-free — the clock, opt-in store, app-reachability
// probe, session check, acquisition, and forward are injected, so the schedule
// gate and orchestration are unit-tested with fakes (no browser, no tab, no
// network). The background service worker binds the real chrome APIs
// (`chrome.alarms` tick, `chrome.tabs`, the first-page interception / runReplay).
//
// Acquisition differs by build (ADR-0035) but this brain does not care: `acquire`
// is injected — the store build passes a background-tab/first-page fetch, the
// experimental build passes a `runReplay` call. Both are bounded by a depth cap
// and the desktop's Identity Dedup (S8.1) discards the knowns re-sent, so there is
// no client-side stop-on-knowns here.

import type { CaptureItem } from './raw-capture';

import type { DirectResult } from './delivery';
import type { QueueStore } from './offline-queue';
// Type-only (erased at build) — importing the replay TYPES does NOT pull replay
// runtime code into the store bundle; `runReplay` is injected, never imported here.
import type { ReplayDeps, ReplayOutcome, ReplayTemplate } from './replay';

// --- opt-in + first-ingest reveal (per platform) ---------------------------
//
// The toggle is DEFAULT-OFF and stays HIDDEN until the first ingest on that
// platform: `isPeriodicAvailable` (has this platform ever ingested?) gates whether
// the popup shows the toggle at all; `isPeriodicEnabled` is the user's opt-in.
// Keyed per platform so v2 platforms slot in without change (v1 = X only). Mirrors
// the Real-time Capture opt-in (`REALTIME_KEY` / `isRealtimeEnabled`).

/** `chrome.storage.local` key for a platform's Periodic Check opt-in. Exported so
 *  the SW's storage-change listener watches the SAME key this module writes. */
export const periodicEnabledKey = (platform: string): string => `siraf:${platform}:periodic`;
const ingestedKey = (platform: string): string => `siraf:${platform}:ingested`;

/** The user's opt-in for a platform's Periodic Check (absent → off). */
export async function isPeriodicEnabled(store: QueueStore, platform: string): Promise<boolean> {
  return (await store.get<boolean>(periodicEnabledKey(platform))) === true;
}

/** Persist the opt-in. */
export async function setPeriodicEnabled(
  store: QueueStore,
  platform: string,
  on: boolean,
): Promise<void> {
  await store.set(periodicEnabledKey(platform), on);
}

/** Whether the toggle should be OFFERED — true once the platform has ingested once. */
export async function isPeriodicAvailable(store: QueueStore, platform: string): Promise<boolean> {
  return (await store.get<boolean>(ingestedKey(platform))) === true;
}

/** Record that a platform has ingested at least once (reveals its toggle). Idempotent. */
export async function markIngested(store: QueueStore, platform: string): Promise<void> {
  await store.set(ingestedKey(platform), true);
}

/** Why a scheduled tick did nothing — each a cheap, no-side-effect skip. */
export type SkipReason = 'disabled' | 'too_soon' | 'app_unreachable' | 'signed_out';

export type PeriodicCheckResult =
  | { ran: true; count: number }
  | { ran: false; reason: SkipReason };

export interface PeriodicCheckDeps {
  now: () => number;
  /** Minimum gap between checks; a tick sooner than this is skipped. */
  intervalMs: number;
  /** Opt-in gate — nothing runs until the user enables it (default off). */
  isEnabled: () => Promise<boolean>;
  /** Is the desktop app reachable? (A check with nowhere to send is wasted.) */
  probeAppReachable: () => Promise<boolean>;
  /** Is the platform session live? (A logged-out session would hit a re-auth wall.) */
  isSessionLive: () => Promise<boolean>;
  getLastCheckAt: () => Promise<number | undefined>;
  setLastCheckAt: (t: number) => Promise<void>;
  /** Fetch the newest slice — store: background tab + first page; experimental: runReplay. */
  acquire: () => Promise<CaptureItem[]>;
  /**
   * Send to the desktop (`Delivery.deliverDirect`); the desktop dedups. Reports
   * what reached a live port, so `count` is delivered items — not acquired ones.
   */
  forward: (items: CaptureItem[]) => DirectResult;
}

/**
 * Run one scheduled tick. Gates are resolved in **short-circuit order** so a cheap
 * skip (disabled / too-soon) never opens the app-reachability probe or the session
 * check. A skip is a pure no-op — it never forwards, retries, queues, or advances
 * the last-check time — so the next scheduled tick simply tries again.
 */
export async function runPeriodicCheck(deps: PeriodicCheckDeps): Promise<PeriodicCheckResult> {
  if (!(await deps.isEnabled())) return { ran: false, reason: 'disabled' };

  const now = deps.now();
  const lastCheckAt = await deps.getLastCheckAt();
  if (lastCheckAt !== undefined && now - lastCheckAt < deps.intervalMs) {
    return { ran: false, reason: 'too_soon' };
  }

  // Only now — after the free gates pass — touch the app / platform (the I/O gates).
  if (!(await deps.probeAppReachable())) return { ran: false, reason: 'app_unreachable' };
  if (!(await deps.isSessionLive())) return { ran: false, reason: 'signed_out' };

  const items = await deps.acquire();
  const { sent } = deps.forward(items);
  await deps.setLastCheckAt(now);
  return { ran: true, count: sent };
}

// --- experimental-build acquisition (ADR-0035) -----------------------------

export interface ReplayAcquireDeps {
  /** The captured Bookmarks request template; null until one is harvested. */
  template: ReplayTemplate | null;
  /** Depth cap — the newest N bookmarks (the desktop dedups the knowns). */
  cap: number;
  /** Injected so this stays chrome-free AND the store bundle never imports replay. */
  runReplay: (deps: ReplayDeps) => Promise<ReplayOutcome>;
  /** Keeps the MV3 SW alive across replay's paced waits. */
  keepAlive: () => void;
  /** Cancel hook (the popup's Cancel shares the replay mutex); defaults to never-stop. */
  shouldStop?: () => boolean;
  /**
   * The replay's own stop reason, reported before this resolves.
   *
   * Without it the caller cannot tell "nothing new" from "X rate-limited us" —
   * both are just an empty array — and a scheduled tick would announce every
   * outcome as a success.
   */
  onOutcome?: (reason: ReplayOutcome['reason']) => void;
}

/**
 * Experimental Periodic Check acquisition: fetch the newest slice via **Active
 * Replay** (credentialed `fetch` + cursor pagination, no tab), bounded by `cap`.
 * `runReplay` forwards pages into a local buffer which we return for the brain to
 * deliver — one forward path. Returns `[]` when no template has been captured yet
 * (same constraint as manual Active Replay); the brain then no-ops that tick.
 */
export async function acquireViaReplay(deps: ReplayAcquireDeps): Promise<CaptureItem[]> {
  if (!deps.template) return [];
  const collected: CaptureItem[] = [];
  const outcome = await deps.runReplay({
    template: deps.template,
    target: deps.cap,
    forward: (items) => collected.push(...items),
    onProgress: () => {},
    shouldStop: deps.shouldStop ?? (() => false), // bounded by `cap`; caller may add a cancel
    keepAlive: deps.keepAlive,
  });
  deps.onOutcome?.(outcome.reason);
  return collected;
}
