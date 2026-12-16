// Real-time Capture brain (ADR-0037): opt-in, go-forward capture of new Chrome
// bookmarks. Chrome-free — the opt-in flag store, the parent lookup, delivery, and
// notifications are injected so the gating ("do nothing until the user opts in")
// and the bulk-import nudge are unit-tested with fakes. The background entrypoint
// binds `chrome.bookmarks.onCreated` / `.onImportEnded` + `chrome.bookmarks.get`.
//
// It is deliberately opt-in / default-off: `onCreated` fires for EVERY future
// bookmark everywhere (broader than X's page-riding capture), so the always-on
// breadth is kept visible + revocable.

import { mapChromeNode } from './chrome-map';
import type { BookmarkNode } from './chrome-map';
import type { RawBookmark } from '@siraf/contracts';
import type { QueueStore } from './offline-queue';

/** `chrome.storage.local` key for the Real-time Capture opt-in (default off). */
export const REALTIME_KEY = 'siraf:chrome:realtime';

/** Whether Real-time Capture is enabled (absent → off). */
export async function isRealtimeEnabled(store: QueueStore): Promise<boolean> {
  return (await store.get<boolean>(REALTIME_KEY)) === true;
}

/** Persist the Real-time Capture opt-in. */
export async function setRealtimeEnabled(store: QueueStore, on: boolean): Promise<void> {
  await store.set(REALTIME_KEY, on);
}

export interface RealtimeDeps {
  /** Is the opt-in on? (Nothing happens until the user enables it.) */
  isEnabled: () => Promise<boolean>;
  /** Resolve the created node's parent for folder/container logic (chrome.bookmarks.get). */
  getParent: (parentId: string | undefined) => Promise<BookmarkNode | undefined>;
  /** Durable delivery — survives a closed app (Delivery.deliverDurable). */
  deliver: (items: RawBookmark[]) => Promise<void> | void;
}

/**
 * Handle one `chrome.bookmarks.onCreated`. Returns whether a bookmark was
 * delivered — `false` when disabled or when a *folder* (no url) was created.
 */
export async function handleCreated(node: BookmarkNode, deps: RealtimeDeps): Promise<boolean> {
  if (!(await deps.isEnabled())) return false;
  const parent = await deps.getParent(node.parentId);
  const bookmark = mapChromeNode(node, parent);
  if (!bookmark) return false;
  await deps.deliver([bookmark]);
  return true;
}

export interface ImportEndedDeps {
  isEnabled: () => Promise<boolean>;
  /**
   * Show the nudge. Takes no text: the wording is the entrypoint's to choose,
   * from the catalog, in the reader's language — this module used to hold the
   * one user-visible English string that never reached `i18n`.
   */
  notify: () => void;
}

/**
 * Handle `chrome.bookmarks.onImportEnded`. Chrome suppresses `onCreated` during a
 * bulk import, so those bookmarks would silently miss Real-time Capture — nudge the
 * user to run Batch Import (never auto-run). Returns whether a nudge was shown.
 */
export async function handleImportEnded(deps: ImportEndedDeps): Promise<boolean> {
  if (!(await deps.isEnabled())) return false;
  deps.notify();
  return true;
}
