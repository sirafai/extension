/* THE BEARER X'S OWN CLIENT USES, READ FROM X'S OWN CLIENT.
 *
 * X's GraphQL refuses a request without an `authorization` header. The value is
 * not a credential and not the reader's — it identifies the web client, and the
 * ACCOUNT is the `auth_token` cookie the browser attaches by itself. But it is
 * still a token, and a token does not belong in our source:
 *
 *   - It ROTS. The copy that was baked in had been truncated at the `=` — read
 *     as base64 padding when the token continues past it — so it was 60
 *     characters of a 104-character value and every request it signed came back
 *     401. Worse than a hard failure: the queue reads 401 as a signed-out
 *     account and halts for the session, so one article killed all fetching.
 *   - It is X's to change. Pinning it is the same mistake as pinning a query id
 *     (ADR-0013), and it fails the same silent way.
 *
 * So it is read at runtime from the scripts the page has already loaded — the
 * same place X's client gets it, on the same origin, at the moment it is
 * needed. Nothing is stored and nothing is shipped.
 */

/** Read once per page: the bundle does not change under a loaded tab. */
let cached: string | null = null;
let reading: Promise<string | null> | null = null;

/** X's client bundles are served from here and nowhere else. */
const BUNDLE_HOST = 'abs.twimg.com';

/* A long run of the base64 alphabet after the leading padding X's tokens all
 * start with. `%3D` is an encoded `=` INSIDE the value — the truncation bug —
 * so the class has to include `%`, and the match must not stop at it. */
const BEARER = /AAAAAAAAAA[A-Za-z0-9%_-]{40,}/;

/**
 * The bearer, or null when it cannot be found — in which case the caller must
 * not fetch. A guess is worse than not asking: a wrong token spends the
 * account's rate limit and reads as a signed-out session.
 */
export async function readWebBearer(
  scripts: () => string[] = defaultScripts,
  fetchText: (url: string) => Promise<string> = defaultFetchText,
): Promise<string | null> {
  if (cached) return cached;
  if (reading) return reading;

  reading = (async () => {
    for (const src of scripts()) {
      try {
        const found = BEARER.exec(await fetchText(src))?.[0];
        if (!found) continue;
        // Stored decoded: it goes into a header, not into a URL.
        cached = `Bearer ${found.replace(/%3D/gi, '=')}`;
        return cached;
      } catch {
        // A bundle that will not load is not an error worth failing on; the
        // token is in one of them and any one will do.
      }
    }
    return null;
  })().finally(() => {
    reading = null;
  });

  return reading;
}

function defaultScripts(): string[] {
  return [...document.querySelectorAll('script[src]')]
    .map((s) => (s as HTMLScriptElement).src)
    .filter((src) => src.includes(BUNDLE_HOST));
}

function defaultFetchText(url: string): Promise<string> {
  return fetch(url).then((res) => res.text());
}

/** Forget the cached value — for tests, and for a page that has navigated. */
export function forgetWebBearer(): void {
  cached = null;
  reading = null;
}
