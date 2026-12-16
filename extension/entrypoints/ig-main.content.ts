// MAIN-world Instagram interceptor (ADR-0054, same shape as `x-main.content.ts`).
//
// Present in the build ONLY when it is made with `SIRAF_INSTAGRAM=1`; the default
// build has no Instagram script and no Instagram host permission (see
// `wxt.config.ts`). It reads what Instagram's own page already asked for and
// received, and tees the response body to the ISOLATED orchestrator.
//
// WHAT IT NEVER TOUCHES: request headers, cookies, `document.cookie`, tokens. The
// only inputs are the request URL + method and the response body. It makes no
// request of its own.

import { defineContentScript } from 'wxt/utils/define-content-script';
import { classifyInstagramRequest } from '../lib/routes/instagram';

import { makeBridgeMessage } from '../lib/bridge';
import type { InterceptPayload } from '../lib/bridge';

/** A response body larger than this is not teed (a feed page is well under it). */
const MAX_BODY_CHARS = 8_000_000;

export default defineContentScript({
  matches: ['https://www.instagram.com/*'],
  world: 'MAIN',
  runAt: 'document_start',
  main() {
    const nonce = crypto.randomUUID();
    const origin = location.origin;
    const xhrRequests = new WeakMap<XMLHttpRequest, { url: string; method: string }>();

    const tee = (payload: InterceptPayload): void => {
      try {
        window.postMessage(makeBridgeMessage(nonce, payload), origin);
      } catch {
        /* teeing is best-effort — never disturb the page */
      }
    };

    const forward = (op: string, url: string, status: number, body: string | null): void => {
      if (body !== null && body.length > MAX_BODY_CHARS) return;
      tee({ op, url, status, requestBody: null, responseBody: body });
    };

    // --- fetch ---
    const originalFetch = window.fetch;
    const patchedFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const response = await originalFetch(input, init);
      try {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input instanceof Request
                ? input.url
                : String(input);
        const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
        const request = classifyInstagramRequest(url, method);
        if (request && request.kind !== 'unsave') {
          const responseClone = response.clone();
          void responseClone.text().then(
            (text) => forward(request.kind, url, response.status, request.kind === 'save' ? null : text),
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
    const xhrProto = XMLHttpRequest.prototype;
    const forwardOpen = xhrProto.open as (
      this: XMLHttpRequest,
      method: string,
      url: string | URL,
      ...rest: unknown[]
    ) => void;
    const originalSend = xhrProto.send;

    xhrProto.open = function patchedOpen(this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
      xhrRequests.set(this, { url: typeof url === 'string' ? url : url.href, method });
      forwardOpen.call(this, method, url, ...rest);
    };

    xhrProto.send = function patchedSend(this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
      const seen = xhrRequests.get(this);
      const request = seen ? classifyInstagramRequest(seen.url, seen.method) : null;
      if (seen && request && request.kind !== 'unsave') {
        this.addEventListener('load', () => {
          try {
            const text = this.responseType === '' || this.responseType === 'text' ? this.responseText : null;
            forward(request.kind, seen.url, this.status, request.kind === 'save' ? null : text);
          } catch {
            /* skip */
          }
        });
      }
      return originalSend.call(this, body ?? null);
    };
  },
});
