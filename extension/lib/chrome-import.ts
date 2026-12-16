// Batch Import brain (ADR-0037): read the whole local Chrome bookmark tree once,
// map it to RawBookmarks, and deliver them straight to the desktop. Chrome-free
// on purpose — `getTree` / liveness / delivery are injected so the "gated on the
// app being open, otherwise import nothing" rule is unit-tested with fakes. The
// background entrypoint binds `chrome.bookmarks.getTree()` + `Delivery`.
//
// Unlike X's Batch Backfill (a spawned tab + synthetic scroll + pacing over a
// remote timeline), this is a single in-memory read — no tab, no scroll, no
// account-safety surface. It uses `deliverDirect` (app-open-gated, bypasses the
// bounded Offline Queue), so it must refuse when the desktop is closed rather than
// silently overflow.

import { mapChromeTree } from './chrome-map';
import type { BookmarkNode } from './chrome-map';
import type { RawBookmark } from '@siraf/contracts';

import type { DirectResult } from './delivery';

export interface ChromeImportDeps {
  /** Is the desktop reachable? (Batch Import is gated on it — deliverDirect has no queue.) */
  isAppOpen: () => Promise<boolean>;
  /** The whole `chrome.bookmarks` tree (`getTree()` result). */
  getTree: () => Promise<BookmarkNode[]>;
  /**
   * Send the mapped items to the desktop, reporting how many reached a live
   * port (`Delivery.deliverDirect`). The count comes from the send, not from
   * the array handed over: the app-open check above is a precondition, not a
   * guarantee — the port can still die in the gap.
   */
  deliver: (items: RawBookmark[]) => DirectResult;
}

export interface ChromeImportResult {
  ok: boolean;
  /** Items that actually reached the desktop — what the popup may report. */
  imported: number;
  /**
   * Why it refused, when it did. The popup used to answer every `ok: false`
   * with "Open Siraf first", which is the wrong cause — and actively confusing —
   * when Siraf is open and simply busy with another run.
   */
  reason?: 'app-closed' | 'busy';
}

/** Run one Batch Import. Reports `ok:false` (import nothing) when the app is closed. */
export async function runChromeImport(deps: ChromeImportDeps): Promise<ChromeImportResult> {
  if (!(await deps.isAppOpen())) return { ok: false, imported: 0, reason: 'app-closed' };
  const items = mapChromeTree(await deps.getTree());
  const { sent, ok } = deps.deliver(items);
  return { ok, imported: sent };
}
