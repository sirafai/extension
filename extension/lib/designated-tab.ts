// A tab Siraf opened and is driving (ADR-0015 / ADR-0035).
//
// Two features open tabs: Batch Backfill opens the bookmarks timeline and drives
// a scroll loop in it, and the store build's Periodic Check opens a background
// bookmarks tab just long enough to read the first auto-loaded page. Both need
// the same things — remember which tab is ours, tell that tab what role it has
// when it announces itself, notice when it goes away, and clean up exactly once —
// and both used to be open-coded in the service worker as two mutable records,
// two `chrome.tabs.onRemoved` listeners, and a bare `setTimeout`.
//
// Chrome-free: tab creation/removal and the timer are injected, so the whole
// lifecycle — including the deadline, the closed-early path, and the
// resolve-exactly-once rule — is unit-tested with fakes.
//
// ── The MV3 deadline ───────────────────────────────────────────────────────
// A pending `setTimeout` does NOT keep an MV3 service worker alive. The old
// 30s periodic-tab timeout sat exactly on Chrome's idle-kill deadline, and in
// the precise case it was written for — a signed-out session, where the tab
// never loads a Bookmarks page and so never sends a message — there was no
// event to reset the idle timer. The worker could be terminated before the
// timeout fired: the acquire promise never settled, the last-check time was
// never advanced, and the background tab was left open.
//
// So waiting is an explicit activity here, not an absence of one: while a
// deadline is pending, `keepAlive` is pinged on an interval. A `chrome.*` call
// resets the worker's idle timer, which is what actually buys the time the
// deadline assumes it has.

/** What Siraf is using a tab for. A tab has exactly one role. */
export type TabRole = 'backfill' | 'periodic';

export interface TabDriverDeps {
  /** Open a tab; resolve its id, or null when the browser gave us none. */
  create: (url: string, active: boolean) => Promise<number | null>;
  /** Close a tab. Must not throw for an already-closed tab. */
  remove: (tabId: number) => void;
  /** Schedule `fn` after `ms`; returns a cancel function. */
  schedule: (ms: number, fn: () => void) => () => void;
  /**
   * Ping the browser to reset the MV3 worker's idle timer while waiting.
   * Any trivial `chrome.*` call does it (the SW binds `getPlatformInfo`).
   */
  keepAlive?: () => void;
  /** How often to ping. Comfortably under Chrome's ~30s idle kill. */
  keepAliveEveryMs?: number;
}

export interface AcquireOptions<T> {
  url: string;
  /** Background tabs (`false`) are the point of Periodic Check: nothing steals focus. */
  active: boolean;
  /** Give up after this long and resolve with `empty`. */
  timeoutMs: number;
  /** What to resolve with when the tab reports nothing (timeout / closed / no tab). */
  empty: T;
}

/**
 * Owns every tab Siraf drives.
 *
 * `acquire` is the deep part: open a tab, hold it as the `periodic` tab, wait
 * for it to report or for the deadline, then close it and resolve — exactly
 * once, by whichever of the three paths gets there first.
 */
export class TabDriver<T> {
  readonly #deps: TabDriverDeps;
  readonly #keepAliveEveryMs: number;

  /** The long-lived driven tab (Batch Backfill), if any. */
  #bound: { tabId: number; role: 'backfill' } | null = null;
  /** The one-shot acquisition tab (Periodic Check), if any. */
  #pending: {
    tabId: number;
    settle: (value: T) => void;
    cancelDeadline: () => void;
    cancelHeartbeat: () => void;
  } | null = null;

  constructor(deps: TabDriverDeps) {
    this.#deps = deps;
    this.#keepAliveEveryMs = deps.keepAliveEveryMs ?? 20_000;
  }

  // --- roles ----------------------------------------------------------------

  /** The role Siraf assigned this tab, or null for an ordinary browsing tab. */
  roleOf(tabId: number | undefined): TabRole | null {
    if (tabId === undefined) return null;
    if (this.#bound?.tabId === tabId) return 'backfill';
    if (this.#pending?.tabId === tabId) return 'periodic';
    return null;
  }

  /** Open a tab and hold it as the long-lived Batch Backfill driver. */
  async bind(url: string): Promise<number | null> {
    const tabId = await this.#deps.create(url, true);
    if (tabId === null) return null;
    this.#bound = { tabId, role: 'backfill' };
    return tabId;
  }

  /** The bound tab's id, or null. */
  boundTabId(): number | null {
    return this.#bound?.tabId ?? null;
  }

  /** Forget the bound tab (the run ended). Does not close it — the reader keeps it. */
  unbind(): void {
    this.#bound = null;
  }

  /** Is a one-shot acquisition already in flight? (One check at a time.) */
  get acquiring(): boolean {
    return this.#pending !== null;
  }

  // --- one-shot acquisition -------------------------------------------------

  /**
   * Open a tab, wait for it to report, and close it.
   *
   * Resolves exactly once, whichever happens first: the tab reports (`report`),
   * the reader or the browser closes it (`closed`), or the deadline expires.
   * Always closes the tab and clears both timers on the way out — the leak the
   * old `setTimeout` version could produce when the worker died mid-wait.
   */
  async acquire(options: AcquireOptions<T>): Promise<T> {
    if (this.#pending) return options.empty; // one at a time
    const tabId = await this.#deps.create(options.url, options.active);
    if (tabId === null) return options.empty;

    return new Promise<T>((resolve) => {
      const cancelDeadline = this.#deps.schedule(options.timeoutMs, () =>
        this.#settle(options.empty),
      );
      const cancelHeartbeat = this.#startHeartbeat();
      this.#pending = { tabId, settle: resolve, cancelDeadline, cancelHeartbeat };
    });
  }

  /**
   * The designated tab reported. Returns whether it was actually our tab — a
   * message from any other tab must not resolve someone else's acquisition.
   */
  report(tabId: number | undefined, value: T): boolean {
    if (tabId === undefined || this.#pending?.tabId !== tabId) return false;
    this.#settle(value);
    return true;
  }

  /** A tab went away. Ends whichever role it held. */
  closed(tabId: number, empty: T): { was: TabRole | null } {
    const role = this.roleOf(tabId);
    if (role === 'backfill') {
      this.#bound = null;
      return { was: 'backfill' };
    }
    if (role === 'periodic') {
      this.#settle(empty, { alreadyClosed: true });
      return { was: 'periodic' };
    }
    return { was: null };
  }

  // --- internals ------------------------------------------------------------

  /** Resolve the pending acquisition once, closing the tab and clearing timers. */
  #settle(value: T, opts: { alreadyClosed?: boolean } = {}): void {
    const pending = this.#pending;
    if (!pending) return;
    this.#pending = null;
    pending.cancelDeadline();
    pending.cancelHeartbeat();
    if (!opts.alreadyClosed) this.#deps.remove(pending.tabId);
    pending.settle(value);
  }

  /**
   * Keep the MV3 worker alive for the length of the wait. Without this the
   * deadline is a promise the runtime does not keep.
   */
  #startHeartbeat(): () => void {
    const { keepAlive, schedule } = this.#deps;
    if (!keepAlive) return () => {};
    let cancel = (): void => {};
    let stopped = false;
    const beat = (): void => {
      if (stopped) return;
      keepAlive();
      cancel = schedule(this.#keepAliveEveryMs, beat);
    };
    cancel = schedule(this.#keepAliveEveryMs, beat);
    return () => {
      stopped = true;
      cancel();
    };
  }
}
