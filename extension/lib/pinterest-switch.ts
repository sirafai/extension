// The Pinterest source's on/off switch (ADR-0055). DEFAULT OFF.
//
// Off means nothing happens on pinterest.com at all: the page-side scripts read
// this flag first and, when it is not exactly `true`, draw no button, read no
// response and send nothing. It lives in `chrome.storage.local` beside the
// Chrome real-time opt-in; a popup row flips it, and so does anyone who writes
// the key by hand. Chrome-free: the store is injected, as in `chrome-realtime`.

import type { QueueStore } from './offline-queue';

/** `chrome.storage.local` key for the Pinterest switch (absent → off). */
export const PINTEREST_KEY = 'siraf:pinterest:enabled';

export async function isPinterestEnabled(store: QueueStore): Promise<boolean> {
  return (await store.get<boolean>(PINTEREST_KEY)) === true;
}

export async function setPinterestEnabled(store: QueueStore, on: boolean): Promise<void> {
  await store.set(PINTEREST_KEY, on);
}
