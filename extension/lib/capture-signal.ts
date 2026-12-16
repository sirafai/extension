// The popup's "Saving…" / "Saved" / "Not saved" for a Real-time Capture.
//
// The service worker hears a capture (an X bookmark click, a Chrome bookmark)
// long before the desktop answers for it, and the popup may be opened at any
// point in between. This keeps the one fact the popup shows: the LAST capture,
// what state it is in, and when that changed. Chrome-free; the SW persists it in
// `chrome.storage.session` so a worker that slept in between still knows.

import type { IngestStatus, RawBookmark } from '@siraf/contracts';

import { isRaw, type CaptureItem } from './raw-capture';

import type { LastCapture } from './messages';

/** What a capture is called on the "Saved" line: `@handle`, a title, or a site. */
export function captureLabel(item: CaptureItem): string | null {
  // A raw capture is unread here (ADR-0061): the popup says "Saved" without a name.
  if (isRaw(item)) return null;
  const bookmark: RawBookmark = item;
  const handle = bookmark.author?.handle?.replace(/^@/, '');
  if (handle) return `@${handle}`;
  const title = bookmark.title?.trim();
  if (title) return title.length > 48 ? `${title.slice(0, 47)}…` : title;
  if (bookmark.url) {
    try {
      return new URL(bookmark.url).hostname.replace(/^www\./, '');
    } catch {
      return null;
    }
  }
  return null;
}

/** Stored outcomes: a duplicate or a deleted one was already in the library. */
const LANDED: ReadonlySet<IngestStatus> = new Set<IngestStatus>(['stored', 'duplicate', 'tombstoned', 'skipped']);

export interface SignalState extends LastCapture {
  /** `platform:sourceId` of the capture this describes. */
  key: string;
}

const keyOf = (b: CaptureItem): string => (isRaw(b) ? `raw:${b.source}:${b.capturedAt}` : `${b.platform}:${b.sourceId}`);

/** A capture was handed to the queue: "Saving…". */
export function saving(bookmark: CaptureItem, now: number): SignalState {
  return { key: keyOf(bookmark), state: 'saving', at: now, label: captureLabel(bookmark) };
}

/** The desktop answered for some queued captures. Only the one the popup is
 *  showing moves it; a backlog draining behind it changes nothing. */
export function delivered(
  current: SignalState | null,
  items: ReadonlyArray<{ bookmark: CaptureItem; status: IngestStatus | undefined }>,
  now: number,
): SignalState | null {
  if (!current || current.state !== 'saving') return current;
  const match = items.find((item) => keyOf(item.bookmark) === current.key);
  if (!match) return current;
  const ok = match.status !== undefined && LANDED.has(match.status);
  return { ...current, state: ok ? 'saved' : 'failed', at: now };
}

/** The capture could not even be queued (storage failed). */
export function failed(current: SignalState | null, now: number): SignalState | null {
  return current ? { ...current, state: 'failed', at: now } : null;
}

/** The public half, for `BackfillStatus.lastCapture`. */
export function publicOf(state: SignalState | null): LastCapture | null {
  return state ? { state: state.state, at: state.at, label: state.label } : null;
}
