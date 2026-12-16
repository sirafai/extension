// What the popup should show, as a decision rather than as DOM.
//
// `render()` used to answer three questions at once — which screen, what to
// append, and whether to keep polling — which made all three untestable and tied
// them together in a way that leaked: a command had to reach in and clear the
// render function's own interval by hand ("so the result stays put instead of
// being wiped by the next 1s refresh") because starting the timer was the
// renderer's job.
//
// Splitting the decision out makes the screen choice and the poll rule plain
// values a test can assert, and leaves painting as painting.

import type { BackfillStatus } from './messages';

/** The one screen the popup is showing. `chooser` is "connected and idle". */
export type Screen =
  | { kind: 'running' }
  | { kind: 'replaying' }
  | { kind: 'app-closed' }
  | { kind: 'approval'; code: string | null }
  | { kind: 'denied' }
  | { kind: 'saving'; label: string | null }
  | { kind: 'saved'; label: string | null }
  | { kind: 'error'; reason: ErrorReason }
  | { kind: 'chooser' };

export type ErrorReason = 'version' | 'signed_out' | 'rate_limited' | 'challenge' | 'failed';

/** How long a finished capture keeps the popup on "Saved" / "Not saved"
 *  before it settles back to the idle screen. */
export const SETTLE_MS = 30_000;

export interface PopupView {
  screen: Screen;
  /** Show the connection line, the version warning, the queued note. */
  connection: {
    open: boolean;
    versionMismatch: boolean;
    /** 0 means "say nothing about the queue". */
    queued: number;
  };
  /**
   * Whether the Chrome Import and Periodic Check sections belong on screen.
   * They are a different source from X, so they show in every idle state — but
   * not over a run in progress.
   */
  showSources: boolean;
  /**
   * Whether to keep polling the SW.
   *
   * A draining backlog counts: opening the popup kicks the flush, and the
   * queued count has to visibly go down.
   */
  poll: boolean;
}

/** Decide what the popup shows for a status. Pure: `now` is passed in.
 *
 *  ORDER IS THE DESIGN. A run in progress wins (its Cancel must stay reachable),
 *  then a closed app (nothing else can happen), then the consent question (no
 *  save can land until it is answered), then anything wrong, then the last
 *  capture while it is fresh, and only then the idle screen. */
export function viewFor(status: BackfillStatus, now: number = Date.now()): PopupView {
  const fresh = status.lastCapture && now - status.lastCapture.at < SETTLE_MS ? status.lastCapture : null;
  const screen: Screen = status.running
    ? { kind: 'running' }
    : status.replaying
      ? { kind: 'replaying' }
      : !status.appOpen
        ? { kind: 'app-closed' }
        : status.pairing === 'pending'
          ? { kind: 'approval', code: status.pairCode }
          : status.pairing === 'denied'
            ? { kind: 'denied' }
            : status.versionMismatch
              ? { kind: 'error', reason: 'version' }
              : status.lastError
                ? { kind: 'error', reason: status.lastError }
                : fresh?.state === 'saving'
                  ? { kind: 'saving', label: fresh.label }
                  : fresh?.state === 'failed'
                    ? { kind: 'error', reason: 'failed' }
                    : fresh?.state === 'saved'
                      ? { kind: 'saved', label: fresh.label }
                      : { kind: 'chooser' };

  const busy = status.running || status.replaying;
  return {
    screen,
    connection: {
      open: status.appOpen,
      versionMismatch: status.versionMismatch,
      queued: status.queued,
    },
    /* Not over a run, and not while Siraf is still deciding whether this
       extension may save at all. */
    showSources: !busy && screen.kind !== 'approval' && screen.kind !== 'denied',
    /* Waiting for an answer or a fresh capture to settle is live too. */
    poll: busy || status.queued > 0 || screen.kind === 'approval' || screen.kind === 'saving' || fresh !== null,
  };
}
