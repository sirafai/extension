// The message router: one dispatch table for everything the SW answers.
//
// `chrome.runtime.onMessage` has a protocol that is easy to get subtly wrong and
// impossible to see when you do: a listener must return `true` to keep the reply
// channel open for an async answer, and if it returns `false` — or throws, or
// simply forgets to call `sendResponse` — the sender's `sendMessage` promise
// hangs forever. The SW used to hand-manage that at seven branch points across
// two separate listeners, with a defensive try/catch in one of them whose comment
// read "Never leave the popup's sendMessage hanging."
//
// So the rule lives here once: a handler returns a value (or a promise of one)
// and the router deals with the channel. A handler that throws answers with
// `undefined` rather than hanging the caller. A handler that returns `undefined`
// is a notification — no reply expected, channel closed immediately.
//
// Chrome-free: the sender and the reply callback are plain arguments, so the
// whole routing table — including "which tab is allowed to send this" — is
// unit-tested without an MV3 runtime.

import { messageType } from './messages';

/** Who sent a message. The SW cares about one thing: which tab, if any. */
export interface Sender {
  tabId?: number | undefined;
}

/**
 * The shape `chrome.runtime.MessageSender` presents to the router — structural,
 * so the real listener type satisfies it without a cast and a test can pass a
 * plain object.
 */
export interface ChromeSender {
  tab?: { id?: number | undefined } | undefined;
}

/**
 * One handler. Returning `undefined` (or a promise of it) means "no reply";
 * anything else is sent back to the caller.
 */
export type MessageHandler = (
  message: unknown,
  sender: Sender,
) => unknown | Promise<unknown>;

/** A dispatch table keyed by message type. */
export type Routes = Record<string, MessageHandler>;

/**
 * The listener signature `chrome.runtime.onMessage` expects. Returning `true`
 * keeps the reply channel open for an async `sendResponse`.
 */
export type RouterListener = (
  message: unknown,
  sender: ChromeSender,
  sendResponse: (response?: unknown) => void,
) => boolean;

/**
 * Build a listener from a dispatch table.
 *
 * Merging is deliberate and is what lets the experimental Active-Replay block
 * contribute its handlers to the SAME table instead of registering a second
 * listener: `BACKFILL.cancel` used to be handled by both listeners at once, so
 * cancel semantics depended on Chrome dispatching to every registered listener —
 * something nothing stated and no test covered.
 */
export function createRouter(routes: Routes): RouterListener {
  return (message, sender, sendResponse) => {
    const type = messageType(message);
    if (type === null) return false;
    // `Object.hasOwn`, not a plain lookup: a message typed `constructor` or
    // `toString` would otherwise resolve to an inherited `Object.prototype`
    // member and get CALLED as a handler, echoing the sender's own message back
    // as the reply. The `type` here is attacker-chosen text from another process.
    if (!Object.hasOwn(routes, type)) return false;
    const handler = routes[type];
    if (typeof handler !== 'function') return false;

    let result: unknown;
    try {
      result = handler(message, { tabId: sender.tab?.id });
    } catch (error) {
      console.warn(`[siraf] handler for ${type} threw:`, error);
      sendResponse(undefined);
      return false;
    }

    if (!isPromise(result)) {
      // A synchronous handler that produced nothing is a notification: close the
      // channel rather than leaving the sender waiting on a reply never coming.
      if (result === undefined) return false;
      sendResponse(result);
      return false;
    }

    // Async: keep the channel open and ALWAYS answer, including on rejection.
    result.then(
      (value) => sendResponse(value),
      (error: unknown) => {
        console.warn(`[siraf] handler for ${type} rejected:`, error);
        sendResponse(undefined);
      },
    );
    return true;
  };
}

function isPromise(value: unknown): value is Promise<unknown> {
  return typeof (value as { then?: unknown } | null)?.then === 'function';
}
