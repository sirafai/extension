// ISOLATED-world orchestrator for pinterest.com (ADR-0055). It does nothing
// until the owner has turned the Pinterest switch on (default off), and even
// then it sends NOTHING until the owner clicks the button it draws:
//
//   - it arms the MAIN tee, which hands over the pages' own data responses;
//   - it keeps the pins of THIS page in memory (cleared when the page changes);
//   - on a pin page, a board page or a Saved page it shows one button;
//   - a click sends what the page has already shown as ordinary capture
//     messages, the same ones the X orchestrator sends. No scrolling, no
//     requests, no cookies, no tokens: it reads only what is already there.

import { defineContentScript } from 'wxt/utils/define-content-script';

import { classifyPath } from '../lib/routes/pinterest';
import type { DomCard, PinterestPage } from '../lib/routes/pinterest';

import { acceptTee, makeArm } from '../lib/pinterest-bridge';
import { PinPool, pageCapture } from '../lib/pinterest-capture';
import { isPinterestEnabled } from '../lib/pinterest-switch';
import { chromeStore } from '../lib/chrome-store';
import { CAPTURE_MESSAGE } from '../lib/messages';
import { direction, t } from '../lib/i18n';

const HOST_ID = 'siraf-pinterest-save';

/** The board's own heading, when the page has one. */
function boardHeading(): string | undefined {
  const text = document.querySelector('h1')?.textContent?.trim();
  return text && text.length > 0 ? text : undefined;
}

/** What is drawn right now, as plain data: every card that links to a pin. */
function visibleCards(page: PinterestPage): DomCard[] {
  if (page.kind === 'pin') {
    // The pin page's own picture and title, from the page's share metadata.
    const image = document.querySelector<HTMLMetaElement>('meta[property="og:image"]')?.content;
    const title = document.querySelector<HTMLMetaElement>('meta[property="og:title"]')?.content;
    return image ? [{ href: location.pathname, src: image, alt: title }] : [];
  }
  const cards: DomCard[] = [];
  for (const a of document.querySelectorAll<HTMLAnchorElement>('a[href*="/pin/"]')) {
    const img = a.querySelector('img');
    if (!img) continue;
    cards.push({ href: a.getAttribute('href') ?? '', srcset: img.srcset || undefined, src: img.currentSrc || img.src, alt: img.alt });
  }
  return cards;
}

export default defineContentScript({
  matches: ['https://*.pinterest.com/*'],
  // Not in the manifest: registered at run time, only while the switch is on and
  // Chrome's own prompt has been accepted (lib/pinterest-registration.ts).
  registration: 'runtime',
  runAt: 'document_start',
  main() {
    void isPinterestEnabled(chromeStore).then(
      (on) => {
        if (on) start();
      },
      () => undefined, // storage unreadable: stay off
    );
  },
});

function start(): void {
  const pool = new PinPool();
  let page: PinterestPage = classifyPath(location.pathname);
  let busy = false;

  window.addEventListener('message', (event) => {
    const tee = acceptTee(event, location.origin, window);
    if (tee) pool.take(page, tee.resource, tee.status, tee.body);
  });
  window.postMessage(makeArm(true), location.origin);

  // The button, in a shadow root so the page's CSS cannot reach it and ours
  // cannot reach the page. Logical properties only (RTL-safe).
  const host = document.createElement('div');
  host.id = HOST_ID;
  const shadow = host.attachShadow({ mode: 'closed' });
  const style = document.createElement('style');
  style.textContent = `
    button { position: fixed; inset-block-end: 24px; inset-inline-end: 24px; z-index: 2147483647;
      padding-block: 10px; padding-inline: 16px; border: 0; border-radius: 9999px; cursor: pointer;
      background: #15181c; color: #fff; font: 500 13px/1.2 system-ui, -apple-system, sans-serif;
      box-shadow: 0 6px 20px rgba(0,0,0,.35); }
    button:disabled { opacity: .7; cursor: default; }
    button:focus-visible { outline: 2px solid #fff; outline-offset: 2px; }
  `;
  const button = document.createElement('button');
  button.type = 'button';
  button.dir = direction();
  shadow.append(style, button);

  const label = (): string => (page.kind === 'pin' ? t('overlay.pinterestPin') : t('overlay.pinterestPage'));
  const sync = (): void => {
    const here = classifyPath(location.pathname);
    if (JSON.stringify(here) !== JSON.stringify(page)) {
      page = here;
      pool.clear(); // a different page: its pins are not this page's
    }
    const show = page.kind !== 'other';
    if (show && !host.isConnected) document.documentElement.append(host);
    if (!show && host.isConnected) host.remove();
    if (show && !busy) button.textContent = label();
  };

  button.addEventListener('click', () => {
    if (busy) return;
    busy = true;
    button.disabled = true;
    button.textContent = t('overlay.pinterestWorking');
    const capture = pageCapture(page, pool, visibleCards(page), boardHeading(), location.href);
    void (async () => {
      let sent = false;
      if (capture) {
        try {
          await chrome.runtime.sendMessage({ type: CAPTURE_MESSAGE, bookmark: capture });
          sent = true;
        } catch {
          /* SW unavailable: the next click retries; the desktop dedups */
        }
      }
      // How many pins that was is the app's to count (ADR-0061): it reads them.
      button.textContent = sent ? t('overlay.pinterestSent') : t('overlay.pinterestNone');
      setTimeout(() => {
        busy = false;
        button.disabled = false;
        sync();
      }, 2500);
    })();
  });

  // Pinterest navigates without reloading, so the path is checked on a timer.
  sync();
  const onReady = (): void => sync();
  document.addEventListener('DOMContentLoaded', onReady);
  setInterval(sync, 800);
}
