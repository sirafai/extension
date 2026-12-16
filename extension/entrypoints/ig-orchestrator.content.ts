// ISOLATED-world Instagram orchestrator (ADR-0054). Receives what `ig-main`
// teed (nonce + same-frame + same-origin guarded by `BridgeReceiver`), decides
// with the unit-tested `lib/ig-capture.ts`, and sends posts to the service
// worker as ordinary captures. No scrolling, no requests of its own, no
// `chrome.cookies`: the owner browses, the page loads, Siraf keeps a copy.

import { defineContentScript } from 'wxt/utils/define-content-script';

import type { RawCapture } from '@siraf/contracts';

import { INSTAGRAM_ORIGIN } from '../lib/routes/instagram';
import { BridgeReceiver } from '../lib/bridge';
import { ResponseCache } from '../lib/raw-capture';
import { FeedClock, interpretInstagram } from '../lib/ig-capture';
import { CAPTURE_MESSAGE } from '../lib/messages';
import { t } from '../lib/i18n';
import { showToast } from '../lib/page-toast';

/** How long a burst of feed pages is gathered before one toast says how many. */
const TOAST_DEBOUNCE_MS = 1500;

export default defineContentScript({
  matches: ['https://www.instagram.com/*'],
  runAt: 'document_start',
  main() {
    const receiver = new BridgeReceiver(INSTAGRAM_ORIGIN, window);
    const cache = new ResponseCache();
    const clock = new FeedClock();
    let toastTimer: ReturnType<typeof setTimeout> | undefined;

    const send = (capture: RawCapture): void => {
      void chrome.runtime.sendMessage({ type: CAPTURE_MESSAGE, bookmark: capture }).catch(() => {
        /* SW unavailable — quiet; a later view of the post sends it again */
      });
    };

    window.addEventListener('message', (event) => {
      const payload = receiver.accept(event);
      if (!payload) return;

      // Raw (ADR-0061): the app parses the page or the post; it also dedups, so
      // a feed scrolled back over costs nothing but the trip.
      const result = interpretInstagram(
        { op: payload.op, url: payload.url, status: payload.status, responseBody: payload.responseBody },
        cache,
        clock,
        Date.now(),
      );
      if (result.cacheBody !== undefined) cache.add(result.cacheBody);
      if (!result.deliver) return;
      send(result.deliver);
      if (payload.op === 'save') {
        showToast(t('overlay.saved'));
        return;
      }
      // One toast for a burst of feed pages.
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => showToast(t('overlay.saved')), TOAST_DEBOUNCE_MS);
    });
  },
});
