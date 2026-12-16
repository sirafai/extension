// MAIN-world tee for pinterest.com (ADR-0055). Runs in the page's own JS context
// so it can see the page's own data requests; it has NO `chrome.*`. It is armed
// by the ISOLATED orchestrator, and only when the owner turned the Pinterest
// switch on: until then it passes every request straight through untouched,
// reads no response and posts nothing.
//
// What it tees is deliberately small: the resource NAME from the path, the
// status, and the response body the page already received. It never touches a
// request's headers, cookies, body or query string, makes no request of its own,
// and ignores anything that is not a same-origin `/resource/*Resource/get/`.

import { defineContentScript } from 'wxt/utils/define-content-script';

import { acceptArm, makeTee, resourceFromUrl } from '../lib/pinterest-bridge';

export default defineContentScript({
  matches: ['https://*.pinterest.com/*'],
  // Not in the manifest: registered at run time, only while the switch is on and
  // Chrome's own prompt has been accepted (lib/pinterest-registration.ts).
  registration: 'runtime',
  world: 'MAIN',
  runAt: 'document_start',
  main() {
    const origin = location.origin;
    let armed = false;

    window.addEventListener('message', (event) => {
      const on = acceptArm(event, origin, window);
      if (on !== null) armed = on;
    });

    const tee = (resource: string, status: number, body: string): void => {
      try {
        window.postMessage(makeTee({ resource, status, body }), origin);
      } catch {
        /* best-effort; never disturb the page */
      }
    };

    // --- fetch ---
    const originalFetch = window.fetch;
    const patchedFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const response = await originalFetch(input, init);
      if (!armed) return response;
      try {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input instanceof Request ? input.url : '';
        const resource = resourceFromUrl(url, origin);
        if (resource) {
          const clone = response.clone(); // the page still consumes the original
          void clone.text().then(
            (body) => tee(resource, response.status, body),
            () => undefined,
          );
        }
      } catch {
        /* never let interception throw into the page */
      }
      return response;
    };
    window.fetch = patchedFetch as typeof window.fetch;

    // --- XHR ---
    const proto = XMLHttpRequest.prototype;
    const urls = new WeakMap<XMLHttpRequest, string>();
    const forwardOpen = proto.open as (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) => void;
    const originalSend = proto.send;

    proto.open = function patchedOpen(this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
      urls.set(this, typeof url === 'string' ? url : url.href);
      forwardOpen.call(this, method, url, ...rest);
    };
    proto.send = function patchedSend(this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
      const url = urls.get(this);
      const resource = armed && url ? resourceFromUrl(url, origin) : null;
      if (resource) {
        this.addEventListener('load', () => {
          try {
            if (this.responseType === '' || this.responseType === 'text') tee(resource, this.status, this.responseText);
          } catch {
            /* skip */
          }
        });
      }
      return originalSend.call(this, body ?? null);
    };
  },
});
