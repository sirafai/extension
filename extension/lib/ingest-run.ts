// One ingest run, whatever is doing the acquiring.
//
// Siraf acquires bookmarks four ways — Batch Backfill's synthetic scroll, the
// experimental Active Replay, Chrome's Batch Import, and the Periodic Check —
// and every one of them wants the same lifecycle around the acquisition:
//
//   refuse a second run while one is going  →  refuse when the desktop is
//   closed  →  zero the counters  →  show progress on the badge  →  accept a
//   cancel  →  end with one reason  →  say one sentence about it  →  project a
//   status the popup can poll.
//
// That ladder used to be written out once per feature inside the service
// worker's closure, where no test could reach it, and the copies had already
// drifted: Batch Backfill's five stop reasons and Active Replay's seven
// overlapped but disagreed, so one got a hand-written sentence per reason and
// the other interpolated a raw enum at the reader ("imported 12 (bottom)").
//
// Here the lifecycle is the module and the acquisition is the adapter. Four
// adapters make the seam real rather than hypothetical.
//
// Chrome-free: the reachability probe, the badge, the notifier and the clock are
// injected, so every rule above is unit-tested with fakes.

import type { CaptureItem } from './raw-capture';

import type { DirectResult } from './delivery';

/**
 * Why a run ended — ONE vocabulary for every acquisition path.
 *
 * `blocked` deliberately covers both "X wants a challenge" and "the session is
 * gone": they differ in cause but not in what the reader must do, and splitting
 * them is what let the two old vocabularies drift apart.
 */
export type RunOutcome =
  | 'completed'
  | 'canceled'
  | 'signed_out'
  | 'challenge'
  | 'rate_limited'
  | 'error';

/** What kind of acquisition a run is. Selects the copy and the status field. */
export type RunKind = 'backfill' | 'replay' | 'chrome-import';

/**
 * Which runs announce themselves.
 *
 * A Batch Backfill or an Active Replay outlives the popup — it keeps going with
 * nothing on screen, so an OS notification is the only way the reader learns it
 * finished. A Chrome Batch Import is a local tree read that returns while the
 * popup is still open and reports its count inline, so notifying as well would
 * say the same thing twice.
 */
const ANNOUNCES: ReadonlySet<RunKind> = new Set<RunKind>(['backfill', 'replay']);

export interface RunEnd {
  outcome: RunOutcome;
  imported: number;
}

export interface FinishOptions {
  /**
   * Override whether this ending is announced.
   *
   * The default is per-kind (`ANNOUNCES`), which is about whether the reader is
   * still looking. This is about whether there is anything worth saying: a
   * SCHEDULED run the reader never asked for happens every few hours forever, so
   * "nothing new, again" is noise — but a run that found something, or one that
   * was rate-limited or challenged, is not.
   */
  announce?: boolean;
}

/** Live counters for the popup + badge. */
export interface RunProgress {
  imported: number;
  scanned: number;
}

export interface IngestRunDeps {
  /** Is the desktop reachable? A run with nowhere to send is refused up front. */
  probeAppOpen: () => Promise<boolean>;
  /** Paint the toolbar badge ('' clears it). */
  setBadge: (text: string) => void;
  /** Tell the reader something, once, in their language. */
  notify: (message: RunNotice) => void;
}

/**
 * What the run wants said, as data rather than a sentence — so the one place
 * that owns wording (the SW's i18n catalog) does the wording, and this module
 * stays testable without a locale.
 */
export type RunNotice =
  | { kind: 'run-finished'; run: RunKind; outcome: RunOutcome; imported: number }
  | { kind: 'app-closed'; run: RunKind };

/** A running acquisition, from the caller's side. */
export interface ActiveRun {
  readonly kind: RunKind;
  readonly progress: RunProgress;
}

/**
 * Owns the lifecycle of the one run that may be in flight.
 *
 * Single-flight is a property of the module, not of each caller: there is one
 * badge, one set of counters and one Cancel affordance, and two concurrent
 * credentialed loops against X is exactly what ADR-0014's pacing exists to
 * prevent.
 */
export class IngestRuns {
  readonly #deps: IngestRunDeps;
  #active: { kind: RunKind; progress: RunProgress } | null = null;
  #starting = false;
  #canceled = false;

  constructor(deps: IngestRunDeps) {
    this.#deps = deps;
  }

  /** The run in flight, or null. */
  current(): ActiveRun | null {
    return this.#active;
  }

  /** Is a run of this kind in flight? */
  isRunning(kind?: RunKind): boolean {
    if (!this.#active) return false;
    return kind === undefined || this.#active.kind === kind;
  }

  /** Has the reader asked to stop? Acquisition loops poll this. */
  get canceled(): boolean {
    return this.#canceled;
  }

  /**
   * Take the run slot.
   *
   * Returns `'busy'` when a run (of any kind) already holds it, `'app-closed'`
   * when the desktop is unreachable — the check every path did by hand, in the
   * same order, with the same "Open Siraf first" answer — and `'started'` once
   * the counters are zeroed and the badge is showing.
   */
  async start(kind: RunKind): Promise<'started' | 'busy' | 'app-closed'> {
    if (this.#active || this.#starting) return 'busy';
    this.#starting = true;
    try {
      if (!(await this.#deps.probeAppOpen())) {
        if (ANNOUNCES.has(kind)) this.#deps.notify({ kind: 'app-closed', run: kind });
        return 'app-closed';
      }
      this.#active = { kind, progress: { imported: 0, scanned: 0 } };
      this.#canceled = false;
      this.#deps.setBadge('0');
      return 'started';
    } finally {
      this.#starting = false;
    }
  }

  /** Update the live counters and the badge. Ignored when no run is in flight. */
  progress(next: Partial<RunProgress>): void {
    if (!this.#active) return;
    if (next.imported !== undefined) this.#active.progress.imported = next.imported;
    if (next.scanned !== undefined) this.#active.progress.scanned = next.scanned;
    this.#deps.setBadge(String(this.#active.progress.imported));
  }

  /**
   * Ask the run to stop. The acquisition loop notices via `canceled` and ends
   * itself with `'canceled'` — the run is not torn down from under it.
   */
  cancel(): void {
    if (!this.#active) return;
    this.#canceled = true;
  }

  /**
   * End the run: clear the badge, release the slot, and say one sentence.
   *
   * `imported` may be overridden by the acquisition path, which has the
   * authoritative count (the last progress message can lose a race with done).
   */
  finish(outcome: RunOutcome, imported?: number, opts: FinishOptions = {}): RunEnd | null {
    const active = this.#active;
    if (!active) return null;
    const total = imported ?? active.progress.imported;
    this.#active = null;
    this.#canceled = false;
    this.#deps.setBadge('');
    if (opts.announce ?? ANNOUNCES.has(active.kind)) {
      this.#deps.notify({ kind: 'run-finished', run: active.kind, outcome, imported: total });
    }
    return { outcome, imported: total };
  }
}

/**
 * Map an acquisition's own stop signal onto the shared vocabulary.
 *
 * Both X drivers report why they stopped in their own words; this is the one
 * place those words become the reader's. An unrecognised reason becomes
 * `'completed'` rather than leaking an enum into a sentence.
 */
export function toOutcome(reason: string): RunOutcome {
  switch (reason) {
    case 'canceled':
      return 'canceled';
    case 'signed_out':
      return 'signed_out';
    case 'challenge':
    case 'blocked':
      return 'challenge';
    case 'rate_limited':
      return 'rate_limited';
    case 'error':
    case 'network':
      return 'error';
    // 'limit' and 'bottom' both mean the run reached what it was asked for.
    default:
      return 'completed';
  }
}

/** Items a run delivered, for the callers that report a count. */
export type RunDelivery = (items: CaptureItem[]) => DirectResult;
