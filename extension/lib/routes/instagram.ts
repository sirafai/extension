// Instagram: which requests are the saved feed, a Save click, or a post.
//
// ROUTING, NOT PARSING (ADR-0061). The extension is open source; the parsers that
// turn these sites' responses into saves are the app's and stay private. What
// lives here is only what any interceptor must know to watch the right traffic:
// endpoint names and URL shapes. A copy of the same facts lives in the app's
// adapters; when a site changes an endpoint, both move.

// Which Instagram web requests the capture cares about (ADR-0054).
//
// Pure URL classification, so the MAIN-world interceptor, the ISOLATED
// orchestrator and the tests all agree on one definition. Nothing here fetches:
// Instagram's own page makes these requests, we only look at what comes back
// (ADR-0035's passive posture).
//
// WHAT IS KNOWN AND WHAT IS NOT. `saved-feed` is the endpoint the saved-posts
// page pages through (`GET /api/v1/feed/saved/posts/?count=12&max_id=…`); its
// response shape was read from a recorded sample. `save` is the request Instagram
// fires when the owner presses the Save button; its path is NOT verified against
// a signed-in page — it is matched loosely and treated as best-effort. If it
// never matches, nothing is lost but the one-at-a-time hook: every media object
// Instagram's own pages load still lands in the cache, and the saved feed still
// captures in batch.

export const INSTAGRAM_ORIGIN = 'https://www.instagram.com';

export type InstagramRequestKind =
  /** The saved-posts feed page — every item in it is one of the owner's saves. */
  | 'saved-feed'
  /** The owner pressed Save on a post (`mediaId` is in the path). */
  | 'save'
  /** Unsave — ignored, ingestion is append-only. */
  | 'unsave'
  /** Any other JSON that may carry media objects; feeds the cache only. */
  | 'media';

export interface InstagramRequest {
  kind: InstagramRequestKind;
  /** The digits of the media id, for `save` / `unsave`. */
  mediaId?: string;
}

const SAVE_PATH = /^\/api\/v1\/web\/save\/(\d+)(?:_\d+)?\/(save|unsave)\/?$/;

/** Is this URL on the Instagram web origin (https, `www.instagram.com`)? */
export function isInstagramUrl(url: string, base: string = INSTAGRAM_ORIGIN): boolean {
  try {
    return new URL(url, base).origin === INSTAGRAM_ORIGIN;
  } catch {
    return false;
  }
}

/**
 * Classify one request, or `null` when it is none of our business. Only URLs on
 * the Instagram origin match, so a script on the page cannot get an arbitrary
 * request treated as a capture.
 */
export function classifyInstagramRequest(url: string, method: string, base: string = INSTAGRAM_ORIGIN): InstagramRequest | null {
  let parsed: URL;
  try {
    parsed = new URL(url, base);
  } catch {
    return null;
  }
  if (parsed.origin !== INSTAGRAM_ORIGIN) return null;
  const path = parsed.pathname;

  const save = SAVE_PATH.exec(path);
  if (save && method.toUpperCase() === 'POST') {
    return { kind: save[2] === 'save' ? 'save' : 'unsave', mediaId: save[1]! };
  }
  if (path === '/api/v1/feed/saved/posts/' || path === '/api/v1/feed/saved/posts') {
    return { kind: 'saved-feed' };
  }
  // Pages that carry media objects: the private REST API and the GraphQL route.
  if (path.startsWith('/api/v1/') || path.startsWith('/graphql/') || path === '/api/graphql' || path === '/api/graphql/') {
    return { kind: 'media' };
  }
  return null;
}
