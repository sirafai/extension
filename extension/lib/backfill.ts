// The Batch Backfill decision function (ADR-0014 / ADR-0035) — seam ③.
//
// A PURE reducer over events → actions; the ISOLATED orchestrator owns the side
// effects (scroll the page, send the emitted batch, paint the overlay/badge).
// Keeping the whole scroll-loop lifecycle here — bottom detection, watchdog,
// rate-limit back-off, limit, cancel — makes the risky account-safety logic
// (ADR-0014) unit-testable without a browser. The approach (stagnant-batch bottom
// + watchdog) is harvested from `docs/gatherOS/gatheros_sw.js` (handleImportBatch);
// its replay/background-poll path is out of scope (ADR-0035).

import { X_OPERATIONS } from './routes/x';
import { rawCapture, timelineTweetIds } from './raw-capture';
import type { RawCapture } from '@siraf/contracts';

import { classifyResponse, nextBackoffMs, STAGNANT_LIMIT } from './x-safety';

// The account-safety core is shared with the Active Replay driver (ADR-0035);
// re-exported here so existing call sites (tests, the orchestrator) keep one import.
export { classifyResponse, STAGNANT_LIMIT };
export type { ResponseSignal } from './x-safety';

/**
 * Stop if NO `Bookmarks` response arrives for this long after a scroll — the page
 * stopped fetching (true silent bottom / a short account / a throttled background
 * tab). Reset on EVERY response, so an actively-paging backfill never times out;
 * this only catches the "nothing more is loading" stall.
 */
export const WATCHDOG_MS = 60_000;

/** Conservative jittered scroll cadence with a HARD floor (ADR-0014). */
export const SCROLL_FLOOR_MS = 1_200;
export const SCROLL_BASE_MS = 2_500;

export type BackfillTarget = number | 'all';

export type StopReason = 'limit' | 'bottom' | 'challenge' | 'signed_out' | 'canceled';

export interface BackfillState {
  status: 'running' | 'paused' | 'done';
  target: BackfillTarget;
  imported: number; // unique bookmarks traversed+sent this run (= seenIds.size)
  scanned: number; // raw entries seen (cross-batch repeats included)
  seenIds: Set<string>;
  stagnant: number;
  msSinceProgress: number; // watchdog accumulator
  pauseRemainingMs: number;
  backoffAttempt: number;
  stopReason: StopReason | null;
}

export type BackfillEvent =
  | { type: 'response'; op: string; status: number; body: unknown }
  | { type: 'tick'; elapsedMs: number }
  | { type: 'cancel' };

export type BackfillAction =
  | { type: 'scroll' }
  | { type: 'pause'; backoffMs: number }
  | { type: 'wait' }
  | { type: 'stop'; reason: StopReason };

export interface BackfillResult {
  state: BackfillState;
  action: BackfillAction;
  /** New bookmarks to forward to the desktop this step (deduped within the run). */
  /** The page to send, raw, limited to the posts this run still wants
   *  (`context.only`); the app parses it (ADR-0061). */
  emit: RawCapture[];
}

export function initBackfillState(target: BackfillTarget): BackfillState {
  return {
    status: 'running',
    target,
    imported: 0,
    scanned: 0,
    seenIds: new Set(),
    stagnant: 0,
    msSinceProgress: 0,
    pauseRemainingMs: 0,
    backoffAttempt: 0,
    stopReason: null,
  };
}

/** One step of the backfill state machine. Pure: same (state, event) → same result. */
export function backfillStep(state: BackfillState, event: BackfillEvent): BackfillResult {
  if (state.status === 'done') {
    return { state, action: { type: 'stop', reason: state.stopReason ?? 'canceled' }, emit: [] };
  }
  switch (event.type) {
    case 'cancel':
      return stop(state, 'canceled');
    case 'tick':
      return onTick(state, event.elapsedMs);
    case 'response':
      return onResponse(state, event);
  }
}

function onTick(state: BackfillState, elapsedMs: number): BackfillResult {
  if (state.status === 'paused') {
    const pauseRemainingMs = state.pauseRemainingMs - elapsedMs;
    if (pauseRemainingMs <= 0) {
      // Back-off elapsed — resume scrolling, fresh watchdog window.
      return {
        state: { ...state, status: 'running', pauseRemainingMs: 0, msSinceProgress: 0 },
        action: { type: 'scroll' },
        emit: [],
      };
    }
    return { state: { ...state, pauseRemainingMs }, action: { type: 'wait' }, emit: [] };
  }
  const msSinceProgress = state.msSinceProgress + elapsedMs;
  if (msSinceProgress >= WATCHDOG_MS) {
    return stop(state, 'bottom'); // silent bottom / stuck scroll
  }
  return { state: { ...state, msSinceProgress }, action: { type: 'wait' }, emit: [] };
}

function onResponse(
  state: BackfillState,
  event: { op: string; status: number; body: unknown },
): BackfillResult {
  // Account-safety signals can ride on ANY response (ADR-0014).
  switch (classifyResponse(event.status, event.body)) {
    case 'signed_out':
      return stop(state, 'signed_out');
    case 'challenge':
      return stop(state, 'challenge');
    case 'rate_limited': {
      const backoffMs = nextBackoffMs(state.backoffAttempt);
      return {
        state: {
          ...state,
          status: 'paused',
          pauseRemainingMs: backoffMs,
          backoffAttempt: state.backoffAttempt + 1,
        },
        action: { type: 'pause', backoffMs },
        emit: [],
      };
    }
    case 'ok':
      break;
  }

  // Only the Bookmarks timeline carries backfill content; other OK responses just
  // proved we're not rate-limited, so keep waiting for the page we asked for.
  if (event.op !== X_OPERATIONS.bookmarks || event.status < 200 || event.status >= 300) {
    return { state, action: { type: 'wait' }, emit: [] };
  }

  // The page's posts by id only — enough to count, dedupe and know when the
  // scroll has stopped finding anything; reading them is the app's job.
  const ids = timelineTweetIds(event.body);
  const need = state.target === 'all' ? Infinity : state.target - state.imported;
  const seenIds = new Set(state.seenIds);
  const fresh: string[] = [];
  let scanned = state.scanned;
  for (const id of ids) {
    scanned += 1;
    if (seenIds.has(id)) continue;
    if (fresh.length >= need) continue; // bounded: stop sending past the count (still count scanned)
    seenIds.add(id);
    fresh.push(id);
  }
  const emit: RawCapture[] =
    fresh.length > 0 ? [rawCapture('x.response', event.body, { op: X_OPERATIONS.bookmarks, context: { only: fresh } })] : [];
  const foundNew = fresh.length > 0;
  const imported = seenIds.size;
  const stagnant = foundNew ? 0 : state.stagnant + 1;
  const next: BackfillState = {
    ...state,
    status: 'running',
    scanned,
    seenIds,
    imported,
    stagnant,
    // ANY response resets the watchdog — the stagnant counter (above) handles a
    // page with no new entries; the watchdog only fires when no page arrives at all.
    msSinceProgress: 0,
    backoffAttempt: 0, // a successful page clears the back-off ladder
  };

  if (state.target !== 'all' && imported >= state.target) {
    return { state: { ...next, status: 'done', stopReason: 'limit' }, action: { type: 'stop', reason: 'limit' }, emit };
  }
  if (stagnant >= STAGNANT_LIMIT) {
    return { state: { ...next, status: 'done', stopReason: 'bottom' }, action: { type: 'stop', reason: 'bottom' }, emit };
  }
  return { state: next, action: { type: 'scroll' }, emit };
}

function stop(state: BackfillState, reason: StopReason): BackfillResult {
  return { state: { ...state, status: 'done', stopReason: reason }, action: { type: 'stop', reason }, emit: [] };
}

// --- pace knob (ADR-0014) ---------------------------------------------------

/**
 * The next scroll delay: a jittered cadence clamped to a HARD floor so the knob
 * can never be set to an unsafe rate. `base` is the conservative default; jitter
 * spreads ±`jitterFrac` around it; the result is never below `SCROLL_FLOOR_MS`.
 */
export function scrollDelayMs(
  base: number = SCROLL_BASE_MS,
  jitterFrac = 0.4,
  rng: () => number = Math.random,
): number {
  const safeBase = Math.max(base, SCROLL_FLOOR_MS);
  const jitter = safeBase * jitterFrac * (rng() * 2 - 1); // ±jitterFrac
  return Math.max(SCROLL_FLOOR_MS, Math.round(safeBase + jitter));
}
