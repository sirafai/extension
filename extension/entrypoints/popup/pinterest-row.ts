// The Pinterest switch (ADR-0055), wired to a checkbox the Settings view draws.
// Turning it ON asks Chrome for the Pinterest site permission in Chrome's own
// prompt (this click is the gesture that allows asking); the service worker
// registers the content scripts once both the switch and the permission hold.
// Turning it OFF clears the switch and gives the permission back, which
// unregisters them.

import { chromeStore } from '../../lib/chrome-store';
import { PINTEREST_ORIGINS } from '../../lib/pinterest-registration';
import { isPinterestEnabled, setPinterestEnabled } from '../../lib/pinterest-switch';

async function pinterestActive(): Promise<boolean> {
  return (await isPinterestEnabled(chromeStore)) && (await chrome.permissions.contains({ origins: PINTEREST_ORIGINS }));
}

export function wirePinterest(toggle: HTMLInputElement): void {
  toggle.addEventListener('change', () => {
    if (toggle.checked) {
      // The request comes FIRST and synchronously: it needs this click's gesture.
      // The switch is set before the answer so that, should the prompt close this
      // popup, the service worker still finishes the job when the grant lands.
      const asked = chrome.permissions.request({ origins: PINTEREST_ORIGINS });
      void setPinterestEnabled(chromeStore, true).catch(() => undefined);
      asked.then(
        (granted) => {
          if (granted) return;
          toggle.checked = false;
          void setPinterestEnabled(chromeStore, false).catch(() => undefined);
        },
        () => {
          toggle.checked = false;
          void setPinterestEnabled(chromeStore, false).catch(() => undefined);
        },
      );
      return;
    }
    void setPinterestEnabled(chromeStore, false)
      .then(() => chrome.permissions.remove({ origins: PINTEREST_ORIGINS }))
      .catch((error) => console.warn('[siraf popup] turning Pinterest off failed:', error));
  });
  void pinterestActive().then(
    (on) => {
      toggle.checked = on;
    },
    (error) => console.warn('[siraf popup] reading Pinterest switch failed:', error),
  );
}
