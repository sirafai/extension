// MAIN-world interceptor (ADR-0035). Runs in the page's own JS context so it can
// patch `fetch`/`XHR`, but has NO `chrome.*` access — it only tees matched X
// GraphQL traffic to the ISOLATED orchestrator over `window.postMessage`, tagged
// with a per-load nonce and pinned to this origin. Deliberately thin: no parsing,
// no DOM, no cache — all decisions live in the (unit-tested) ISOLATED side.

import { defineContentScript } from 'wxt/utils/define-content-script';
import { operationFromUrl, isTweetBearingOperation, X_OPERATIONS } from '../lib/routes/x';

import { makeBridgeMessage } from '../lib/bridge';
import type { InterceptPayload } from '../lib/bridge';
import { EXPERIMENTAL } from '../lib/flags';

/** ct0 (the CSRF token) from the page cookie — it's not HttpOnly, so readable. */
function readCt0(): string | undefined {
  const match = /(?:^|;\s*)ct0=([^;]+)/.exec(document.cookie);
  return match?.[1];
}

/** Lowercased request headers from a fetch's Request and/or init (EXPERIMENTAL). */
function normalizeHeaders(input: RequestInfo | URL, init?: RequestInit): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (headers: HeadersInit | undefined): void => {
    if (!headers) return;
    if (headers instanceof Headers) headers.forEach((value, key) => (out[key.toLowerCase()] = value));
    else if (Array.isArray(headers)) for (const [key, value] of headers) out[String(key).toLowerCase()] = String(value);
    else for (const key of Object.keys(headers)) out[key.toLowerCase()] = String((headers as Record<string, string>)[key]);
  };
  if (input instanceof Request) add(input.headers);
  add(init?.headers);
  return out;
}

export default defineContentScript({
  matches: ['https://x.com/*'],
  world: 'MAIN',
  runAt: 'document_start',
  main() {
    console.info('[siraf] x-interceptor loaded (experimental:', EXPERIMENTAL, ')');
    const nonce = crypto.randomUUID();
    const origin = location.origin;
    const xhrUrls = new WeakMap<XMLHttpRequest, string>();

    const tee = (payload: InterceptPayload): void => {
      // Payload is plain JSON; if a clone ever fails, never disturb the page.
      try {
        window.postMessage(makeBridgeMessage(nonce, payload), origin);
      } catch {
        /* swallow — teeing is best-effort */
      }
    };

    const requestBodyOf = (body: unknown): string | null =>
      typeof body === 'string' ? body : null;
    const safeText = (source: Response | Request): Promise<string | null> =>
      source.text().then((text) => text, () => null);

    // EXPERIMENTAL (ADR-0035): post a harvested Bookmarks template to the ISOLATED
    // world. Callers pass any request-header creds; we fall back to the ct0 cookie
    // + public web bearer. Gated at every call, so the store build DCEs this.
    const postReplayTemplate = (url: string, headers: Record<string, string>): void => {
      const full: Record<string, string> = { ...headers };
      // Ensure creds even if the request didn't expose them: ct0 from cookie,
      // the public web bearer as a last resort.
      if (!full['x-csrf-token']) {
        const ct0 = readCt0();
        if (ct0) full['x-csrf-token'] = ct0;
      }
      /* NO BAKED-IN FALLBACK. There used to be a constant here, and it had been
         truncated at the `=` — 60 characters of a 104-character token — so it
         signed every request it touched into a 401. A token in the source rots
         and fails silently; this world sees the real header on the real
         request, and if one has not been seen yet there is nothing to harvest
         and the template is simply not posted. */
      console.info(
        '[siraf] harvest Bookmarks — csrf:',
        Boolean(full['x-csrf-token']),
        'bearer:',
        Boolean(full['authorization']),
        'headers:',
        Object.keys(full).length,
      );
      if (full['authorization'] && full['x-csrf-token']) {
        window.postMessage({ source: 'siraf-x-replay', template: { url, headers: full } }, origin);
        console.info('[siraf] replay template posted');
      }
    };

    // --- fetch (X uses this for GraphQL) ---
    const originalFetch = window.fetch;
    const patchedFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      // Clone a Request-object body BEFORE the fetch consumes it — X may issue
      // the CreateBookmark POST as `fetch(new Request(url, { body }))`, where the
      // tweet_id lives on the Request, not in `init.body`.
      const requestClone = input instanceof Request ? input.clone() : null;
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
        const op = operationFromUrl(url);
        if (EXPERIMENTAL && op) console.debug('[siraf] graphql (fetch):', op);
        // EXPERIMENTAL (ADR-0035): harvest the Bookmarks request for Active-Replay.
        if (EXPERIMENTAL && op === X_OPERATIONS.bookmarks) {
          postReplayTemplate(url, normalizeHeaders(input, init));
        }
        if (op && isTweetBearingOperation(op)) {
          const inlineBody = requestBodyOf(init?.body);
          // Clone so the page still consumes the original response body.
          const responseClone = response.clone();
          void (async () => {
            const requestBody = inlineBody ?? (requestClone ? await safeText(requestClone) : null);
            const responseBody = await safeText(responseClone);
            tee({ op, url, status: response.status, requestBody, responseBody });
          })();
        }
      } catch {
        /* never let interception throw into the page */
      }
      return response;
    };
    // Monkey-patching `fetch` is inherently a structural override (the platform
    // type also carries `preconnect`); the cast acknowledges that.
    window.fetch = patchedFetch as typeof window.fetch;

    // --- XHR (belt-and-suspenders) ---
    const xhrProto = XMLHttpRequest.prototype;
    const xhrHeaders = new WeakMap<XMLHttpRequest, Record<string, string>>();
    // EXPERIMENTAL: record request headers per-XHR so the replay can send the full
    // set (X issues Bookmarks over XHR; setRequestHeader is the only way to read
    // them). Gated → dead-code-eliminated from the store build.
    if (EXPERIMENTAL) {
      const originalSetHeader = xhrProto.setRequestHeader;
      xhrProto.setRequestHeader = function patchedSetHeader(this: XMLHttpRequest, name: string, value: string) {
        let headers = xhrHeaders.get(this);
        if (!headers) {
          headers = {};
          xhrHeaders.set(this, headers);
        }
        headers[name.toLowerCase()] = value;
        return originalSetHeader.call(this, name, value);
      };
    }
    // Forward ALL original args (async/user/password) unchanged via a rest cast,
    // sidestepping the overloaded `open` signature.
    const forwardOpen = xhrProto.open as (
      this: XMLHttpRequest,
      method: string,
      url: string | URL,
      ...rest: unknown[]
    ) => void;
    const originalSend = xhrProto.send;

    xhrProto.open = function patchedOpen(
      this: XMLHttpRequest,
      method: string,
      url: string | URL,
      ...rest: unknown[]
    ) {
      xhrUrls.set(this, typeof url === 'string' ? url : url.href);
      forwardOpen.call(this, method, url, ...rest);
    };

    xhrProto.send = function patchedSend(this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
      const url = xhrUrls.get(this);
      const op = url ? operationFromUrl(url) : null;
      if (EXPERIMENTAL && op) console.debug('[siraf] graphql (xhr):', op);
      // EXPERIMENTAL: harvest the Bookmarks request via XHR (full captured headers).
      if (EXPERIMENTAL && url && op === X_OPERATIONS.bookmarks) postReplayTemplate(url, xhrHeaders.get(this) ?? {});
      if (url && op && isTweetBearingOperation(op)) {
        this.addEventListener('load', () => {
          try {
            tee({
              op,
              url,
              status: this.status,
              requestBody: requestBodyOf(body),
              responseBody: this.responseType === '' || this.responseType === 'text' ? this.responseText : null,
            });
          } catch {
            /* skip */
          }
        });
      }
      return originalSend.call(this, body ?? null);
    };
  },
});
