// The internal messages the popup ↔ background SW ↔ ISOLATED orchestrator exchange
// (`chrome.runtime.sendMessage` / `chrome.tabs.sendMessage`).
//
// This module owns the whole shape of that conversation, not just its type
// strings: every message has a guard, and every message that expects an answer
// declares the answer's type beside it. Before, the strings lived here while the
// shapes were open-coded as casts in three entrypoints — and the single most
// load-bearing message, the `siraf/ready` handshake that decides whether a tab
// becomes a Batch Backfill driver or a Periodic Check tab, was a bare literal in
// two files with its reply declared independently on each side.
//
// Guards, not casts: a message crossing a process is untrusted input. The
// orchestrator's traffic was already guarded; the popup's was cast, which is
// backwards — the popup is the one that can send `{ type }` with any string
// (`start()` took a plain `string`).

import type { FollowUps } from '@siraf/contracts';

import type { CaptureItem } from './raw-capture';

import type { BackfillTarget, StopReason } from './backfill';

// Re-exported so the SW / popup can pull these wire types from one module.
export type { BackfillTarget, StopReason } from './backfill';
export type { ChromeImportResult } from './chrome-import';

// --- the type-string catalog ------------------------------------------------

/** ISOLATED → SW: a Real-time Capture. */
export const CAPTURE_MESSAGE = 'siraf/capture';

/**
 * ISOLATED → SW: "this tab is up." The SW's reply DESIGNATES the tab — backfill
 * driver, Periodic Check tab, or an ordinary browsing tab that should do
 * neither. Every x.com load sends it, which also makes it the cue to flush a
 * queued backlog.
 */
export const READY = 'siraf/ready';

export const BACKFILL = {
  /** popup → SW: begin a backfill of `target` (probes the app first). */
  start: 'siraf/backfill/start',
  /** popup → SW: cancel the running backfill (or replay). */
  cancel: 'siraf/backfill/cancel',
  /** SW → orchestrator (on the bookmarks tab): start the scroll loop. */
  begin: 'siraf/backfill/begin',
  /** SW → orchestrator: abort the scroll loop (cancel / tab going away). */
  abort: 'siraf/backfill/abort',
  /** orchestrator → SW: a parsed batch to forward to the desktop. */
  batch: 'siraf/backfill/batch',
  /** orchestrator → SW: live counts for the badge + popup. */
  progress: 'siraf/backfill/progress',
  /** orchestrator → SW: the run ended. */
  done: 'siraf/backfill/done',
  /** popup → SW: is the desktop reachable, and is a backfill running? */
  status: 'siraf/backfill/status',
} as const;

/** Chrome-bookmarks adapter (popup → SW, ADR-0037). */
export const CHROME = {
  /** popup → SW: run a one-shot Batch Import of the whole chrome.bookmarks tree. */
  import: 'siraf/chrome/import',
} as const;

/** Periodic Check (S8.2, ADR-0015 / ADR-0035). */
export const PERIODIC = {
  /** orchestrator → SW: the first auto-loaded Bookmarks page (items, or [] if none). */
  page: 'siraf/periodic/page',
} as const;

/** Article bodies (ADR-0053) — fetched in the x.com tab, delivered via the SW. */
export const ARTICLE = {
  /** orchestrator → SW: posts whose article bodies just came back. */
  batch: 'siraf/article/batch',
} as const;

// The experimental Active-Replay path (ADR-0035). Only the inert type strings
// live here (harmless in the store bundle); all replay LOGIC is in lib/replay.ts,
// which the store build never imports.
export const REPLAY = {
  /** ISOLATED → SW: a harvested `Bookmarks` request template (url + creds). */
  template: 'siraf/replay/template',
  /** popup → SW: run an Active-Replay import of `target`. */
  start: 'siraf/replay/start',
} as const;

/** Popup v2's captures (popup / shortcut / add-file page → SW). Each may name
 *  the tab; without one it is the tab in front. */
export const SAVE = {
  /** The page with its words: title, description, readable text, author. */
  page: 'siraf/save/page',
  /** The link and its title only. */
  link: 'siraf/save/link',
  /** What shows in the tab, as a picture. */
  visible: 'siraf/capture/visible',
  /** A rectangle the reader drags on the page. */
  region: 'siraf/capture/region',
  /** The whole page, scrolled and stitched. */
  full: 'siraf/capture/full',
  /** A file the reader picked (`{ name, data }`, base64). */
  file: 'siraf/save/file',
  /** Is the tab's page saved, and is its media here? (`{ url, download }`) */
  media: 'siraf/media',
} as const;

/** How a capture ended, for the popup's one line and the page's toast. */
export type SaveOutcome =
  | 'stored'
  | 'duplicate'
  | 'tombstoned'
  | 'queued'
  | 'sent'
  | 'canceled'
  | 'not_a_page'
  | 'too_large'
  | 'unsupported'
  | 'closed'
  | 'not_paired'
  | 'failed';

export interface SaveResult {
  ok: boolean;
  outcome: SaveOutcome;
  /** For a failure: what went wrong, for the console and tests, not for display. */
  detail?: string;
}

/** The SW's answer to `SAVE.media`. */
export interface MediaResult {
  found: boolean;
  missing: number;
  downloading: boolean;
  /** Siraf could not be asked (closed, not allowed). */
  unreachable?: boolean;
}

/** SW → x.com tab: what the app asked to be fetched next (ADR-0061). */
export const X_FOLLOWUPS = 'siraf/x/followups';
/** x.com tab → SW: a Bookmarks page browsed by hand, sent only for the app's
 *  follow-ups (`store: false`); direct, never queued. */
export const X_PROBE = 'siraf/x/probe';

// --- message shapes ---------------------------------------------------------

export interface CaptureMessage {
  type: typeof CAPTURE_MESSAGE;
  /** A save the page made, or a raw capture for the app to parse (ADR-0061). */
  bookmark: CaptureItem;
}

export interface ReadyMessage {
  type: typeof READY;
}

/**
 * The SW's answer to `READY` — the tab designation.
 *
 * Exactly one role is assigned, so this is a tagged union rather than three
 * independent optional booleans: a tab cannot be both a backfill driver and a
 * Periodic Check tab, and the old `{ begin?, target?, periodic? }` shape could
 * express that.
 */
export type ReadyReply =
  | { role: 'backfill'; target: BackfillTarget }
  | { role: 'periodic' }
  | { role: 'none' };

export interface BackfillStartMessage {
  type: typeof BACKFILL.start;
  target: BackfillTarget;
}
export interface BackfillCancelMessage {
  type: typeof BACKFILL.cancel;
}
export interface BackfillBeginMessage {
  type: typeof BACKFILL.begin;
  target: BackfillTarget;
}
export interface BackfillAbortMessage {
  type: typeof BACKFILL.abort;
}
export interface BackfillBatchMessage {
  type: typeof BACKFILL.batch;
  items: CaptureItem[];
}
export interface BackfillProgressMessage {
  type: typeof BACKFILL.progress;
  imported: number;
  scanned: number;
}
export interface BackfillDoneMessage {
  type: typeof BACKFILL.done;
  reason: StopReason;
  imported: number;
}
export interface BackfillStatusMessage {
  type: typeof BACKFILL.status;
}
export interface ChromeImportMessage {
  type: typeof CHROME.import;
}
export interface PeriodicPageMessage {
  type: typeof PERIODIC.page;
  items: CaptureItem[];
}
export interface ArticleBatchMessage {
  type: typeof ARTICLE.batch;
  items: CaptureItem[];
}
export interface ReplayTemplateMessage {
  type: typeof REPLAY.template;
  template: { url: string; headers: Record<string, string> };
}
export interface ReplayStartMessage {
  type: typeof REPLAY.start;
  target: BackfillTarget;
}

/**
 * The SW's answer to a start request (Backfill or Replay).
 *
 * `busy` and `app-closed` are different sentences to the reader, so they are
 * different answers here: a refusal that says only `ok: false` forces the popup
 * to guess, and it used to guess "Open Siraf first" for both.
 */
export interface StartResult {
  ok: boolean;
  reason?: 'app-closed' | 'busy';
}

/** What the SW reports to the popup for connection + live progress. */
export interface BackfillStatus {
  appOpen: boolean;
  /** The desktop's protocol version differs from this build's → "update needed". */
  versionMismatch: boolean;
  /** Captures waiting in the durable Offline Queue (Siraf was unreachable). */
  queued: number;
  running: boolean;
  imported: number;
  scanned: number;
  /** An experimental Active-Replay import is in flight (background, no tab). */
  replaying: boolean;
  replayImported: number;
  /**
   * Whether Siraf has allowed THIS extension to save into it (the connect
   * consent, proposed 2026-12-15). `approved` until the desktop speaks the
   * pairing protocol, which is today's behaviour.
   */
  pairing: 'approved' | 'pending' | 'denied';
  /** The short code Siraf shows beside its question, so the reader can match
   *  the two. Null unless `pairing` is `pending`. */
  pairCode: string | null;
  /** The last real-time capture: being sent, saved, or not saved. */
  lastCapture: LastCapture | null;
  /** Why the last import stopped, when it was not the reader's choice. */
  lastError: 'signed_out' | 'rate_limited' | 'challenge' | 'failed' | null;
  /** The open library's name, as Siraf told this (allowed) install — the
   *  header's "● My library". Null when closed, not allowed, or not told. */
  library: string | null;
}

export interface LastCapture {
  state: 'saving' | 'saved' | 'failed';
  /** ms epoch of the change. */
  at: number;
  /** Who or what was saved, for the "Saved" line: `@handle`. Null when not known. */
  label: string | null;
}

/**
 * The all-zero status.
 *
 * One definition, because this literal used to be hand-written in three places —
 * the SW's happy path, the SW's error path, and the popup's own fallback — so
 * adding a field meant remembering all three.
 */
export function emptyStatus(over: Partial<BackfillStatus> = {}): BackfillStatus {
  return {
    appOpen: false,
    versionMismatch: false,
    queued: 0,
    running: false,
    imported: 0,
    scanned: 0,
    replaying: false,
    replayImported: 0,
    pairing: 'approved',
    pairCode: null,
    lastCapture: null,
    lastError: null,
    library: null,
    ...over,
  };
}

// --- guards -----------------------------------------------------------------

function record(message: unknown): Record<string, unknown> | null {
  if (typeof message !== 'object' || message === null) return null;
  return message as Record<string, unknown>;
}

/** The `type` of any message-shaped value, or null. */
export function messageType(message: unknown): string | null {
  const m = record(message);
  return typeof m?.['type'] === 'string' ? (m['type'] as string) : null;
}

const isArrayOf = (value: unknown): value is CaptureItem[] => Array.isArray(value);

export function isCaptureMessage(message: unknown): message is CaptureMessage {
  const m = record(message);
  return (
    m?.['type'] === CAPTURE_MESSAGE && typeof m['bookmark'] === 'object' && m['bookmark'] !== null
  );
}

export function isReady(message: unknown): message is ReadyMessage {
  return record(message)?.['type'] === READY;
}

export function isBackfillStart(message: unknown): message is BackfillStartMessage {
  const m = record(message);
  return m?.['type'] === BACKFILL.start && typeof m['target'] !== 'undefined';
}

export function isBackfillCancel(message: unknown): message is BackfillCancelMessage {
  return record(message)?.['type'] === BACKFILL.cancel;
}

export function isBackfillBegin(message: unknown): message is BackfillBeginMessage {
  const m = record(message);
  return m?.['type'] === BACKFILL.begin && typeof m['target'] !== 'undefined';
}

export function isBackfillAbort(message: unknown): message is BackfillAbortMessage {
  return record(message)?.['type'] === BACKFILL.abort;
}

export function isBackfillBatch(message: unknown): message is BackfillBatchMessage {
  const m = record(message);
  return m?.['type'] === BACKFILL.batch && isArrayOf(m['items']);
}

export function isBackfillProgress(message: unknown): message is BackfillProgressMessage {
  const m = record(message);
  return (
    m?.['type'] === BACKFILL.progress &&
    typeof m['imported'] === 'number' &&
    typeof m['scanned'] === 'number'
  );
}

export function isBackfillDone(message: unknown): message is BackfillDoneMessage {
  const m = record(message);
  return (
    m?.['type'] === BACKFILL.done &&
    typeof m['reason'] === 'string' &&
    typeof m['imported'] === 'number'
  );
}

export function isBackfillStatus(message: unknown): message is BackfillStatusMessage {
  return record(message)?.['type'] === BACKFILL.status;
}

export function isChromeImport(message: unknown): message is ChromeImportMessage {
  return record(message)?.['type'] === CHROME.import;
}

export function isPeriodicPage(message: unknown): message is PeriodicPageMessage {
  const m = record(message);
  return m?.['type'] === PERIODIC.page && isArrayOf(m['items']);
}

export function isArticleBatch(message: unknown): message is ArticleBatchMessage {
  const m = record(message);
  return m?.['type'] === ARTICLE.batch && isArrayOf(m['items']);
}

export function isReplayTemplate(message: unknown): message is ReplayTemplateMessage {
  const m = record(message);
  const template = record(m?.['template']);
  return m?.['type'] === REPLAY.template && typeof template?.['url'] === 'string';
}

export function isReplayStart(message: unknown): message is ReplayStartMessage {
  const m = record(message);
  return m?.['type'] === REPLAY.start && typeof m['target'] !== 'undefined';
}

/** Type guard for the SW's `READY` answer, read on the content-script side. */
export function isReadyReply(reply: unknown): reply is ReadyReply {
  const r = record(reply);
  const role = r?.['role'];
  return role === 'backfill' || role === 'periodic' || role === 'none';
}

/** A popup-v2 capture request; `tabId` is optional. */
export function isSaveRequest(message: unknown): message is { type: string; tabId?: number } {
  const type = messageType(message);
  return type === SAVE.page || type === SAVE.link || type === SAVE.visible || type === SAVE.region || type === SAVE.full;
}

export function isSaveFile(message: unknown): message is { type: typeof SAVE.file; name: string; data: string } {
  const m = record(message);
  return m?.['type'] === SAVE.file && typeof m['name'] === 'string' && typeof m['data'] === 'string';
}

export function isMediaRequest(message: unknown): message is { type: typeof SAVE.media; url: string; download: boolean } {
  const m = record(message);
  return m?.['type'] === SAVE.media && typeof m['url'] === 'string' && typeof m['download'] === 'boolean';
}

export function isFollowUps(message: unknown): message is FollowUps & { type: typeof X_FOLLOWUPS } {
  const m = record(message);
  return m?.['type'] === X_FOLLOWUPS && Array.isArray(m['articles']) && Array.isArray(m['threads']);
}

export function isProbe(message: unknown): message is { type: typeof X_PROBE; item: CaptureItem } {
  const m = record(message);
  return m?.['type'] === X_PROBE && typeof m['item'] === 'object' && m['item'] !== null;
}
