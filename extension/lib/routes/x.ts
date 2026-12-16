// X: which GraphQL operations Siraf watches, and how to recognise them.
//
// ROUTING, NOT PARSING (ADR-0061). The extension is open source; the parsers that
// turn these sites' responses into saves are the app's and stay private. What
// lives here is only what any interceptor must know to watch the right traffic:
// endpoint names and URL shapes. A copy of the same facts lives in the app's
// adapters; when a site changes an endpoint, both move.

// X (Twitter) GraphQL operation names Siraf cares about.
//
// Matching is by OPERATION NAME — the trailing path segment of a GraphQL URL —
// never the query-ID hash before it (ADR-0013, Schema-Drift resilience). X
// rotates that hash on every deploy, but the operation name is stable, so this
// is what survives schema drift.

/** The X GraphQL operations relevant to ingestion. */
export const X_OPERATIONS = {
  /** Paged bookmarks timeline — drives Batch Backfill. */
  bookmarks: 'Bookmarks',
  /** Real-time "add bookmark" mutation — the live-capture trigger. */
  createBookmark: 'CreateBookmark',
  /** Real-time "remove bookmark" mutation — IGNORED (append-only ingestion). */
  deleteBookmark: 'DeleteBookmark',
  /** `createBookmark` under the name X's web client uses since December 2026
   *  (body `variables.tweetId`, seen live 2026-12-10). */
  bookmarkAdd: 'BookmarkAdd',
  /** `deleteBookmark`'s guessed new name — IGNORED likewise. X's bundle says
   *  `BookmarkDelete` (below); kept so neither spelling reads as a save. */
  bookmarkRemove: 'BookmarkRemove',
  /** `deleteBookmark`'s new name in X's web bundle (2026-12-10). IGNORED. */
  bookmarkDelete: 'BookmarkDelete',
  /**
   * Batched tweet fetch by id. X's own client uses it to load an Article's body
   * (ADR-0053) and it is the one operation Siraf ISSUES rather than observes —
   * see `articleFetchUrl`. It takes `tweetIds[]`, so one call covers many
   * articles.
   */
  tweetResultsByRestIds: 'TweetResultsByRestIds',
  /** A whole conversation around one post — how a thread's other parts are
   *  fetched (ADR-0053 amendment). One conversation per request; nothing to
   *  batch. */
  tweetDetail: 'TweetDetail',
} as const;

export type XOperation = (typeof X_OPERATIONS)[keyof typeof X_OPERATIONS];

/**
 * X's new names for operations Siraf already knows, folded back to the known
 * name by `operationFromUrl` so nothing downstream has to learn two spellings.
 * `BookmarkTimeline` is the Bookmarks page's query in X's December 2026 web
 * client (Relay, `bookmark_timeline_v2`), read from its bundle 2026-12-10.
 */
const OPERATION_ALIASES: Readonly<Record<string, string>> = {
  BookmarkTimeline: X_OPERATIONS.bookmarks,
};

/**
 * Operations whose traffic Siraf tees to the orchestrator. `DeleteBookmark` is
 * deliberately ABSENT — ingestion is append-only, so un-bookmarking is a no-op.
 */
export const X_INTERCEPT_OPERATIONS: ReadonlySet<string> = new Set([
  X_OPERATIONS.bookmarks,
  X_OPERATIONS.createBookmark,
  X_OPERATIONS.bookmarkAdd,
  // Siraf issues this one itself for article bodies, but X's own client issues
  // it too — reading the page's own calls means an article the reader opens on
  // x.com is captured without Siraf having to ask for it at all.
  X_OPERATIONS.tweetResultsByRestIds,
]);

/**
 * Operations whose responses carry tweet nodes worth caching. A heuristic over
 * names Siraf does not enumerate (X has many timeline variants) — a miss just
 * means a Real-time Capture falls back to a minimal bookmark, never a crash.
 *
 * Lives here, with the rest of the operation vocabulary, rather than in the
 * MAIN-world script: an X rename should turn one test red in one package, and
 * this is the predicate that decides what gets seen at all.
 */
const TWEET_BEARING = /Timeline$|^TweetDetail$|^UserTweets|^Likes$|Conversation|^TweetResultByRestId$/;

/** Whether an operation's response is worth teeing for the Tweet Cache. */
export function isTweetBearingOperation(operation: string): boolean {
  return X_INTERCEPT_OPERATIONS.has(operation) || TWEET_BEARING.test(operation);
}

/**
 * The `fieldToggles` X sends when it wants an Article's body, observed on a live
 * request (2026-09-19). `withArticlePlainText` is the one X leaves OFF and Siraf
 * turns ON: the flat text is what `bookmarks.text` — and therefore FTS and the
 * text embedding — can actually read, while the rich state keeps the headings
 * the reading view needs. One call returns both (ADR-0053).
 */
export const ARTICLE_FIELD_TOGGLES = {
  withArticleRichContentState: true,
  withArticlePlainText: true,
  withArticleSummaryText: true,
  withArticleVoiceOver: false,
  withPayments: false,
} as const;

/**
 * How many article ids ride in one `TweetResultsByRestIds` call.
 *
 * Four, because that is what X's own client sent in the observed request. This
 * is the one place Siraf generates traffic rather than watching it (ADR-0035's
 * passive-by-default posture, narrowed by ADR-0053), so the batch size matches
 * first-party behaviour exactly rather than optimising for fewer round trips.
 */
export const ARTICLE_BATCH_SIZE = 4;

/**
 * Extract the GraphQL operation name from a request URL. X URLs look like
 * `/i/api/graphql/<queryId>/<OperationName>?variables=…`; we read the segment
 * AFTER the rotating query-ID, so a query-ID rotation never breaks matching.
 * Returns `null` when the URL isn't an X GraphQL endpoint.
 */
export function operationFromUrl(url: string): string | null {
  // Match the PATH only — strip any query/fragment first so a value like
  // `?next=/i/api/graphql/x/Bookmarks` can't masquerade as the real path. The
  // operation is the final path segment after `/graphql/<id>/`.
  const path = url.split(/[?#]/, 1)[0] ?? url;
  // Two homes: `x.com/i/api/graphql/…` (until late 2026) and
  // `api.x.com/graphql/…`, where X's web client moved it (observed 2026-12-10).
  // The bare `/graphql/` form counts only on that host — it is too common a
  // path to read as X's anywhere else.
  const match =
    /\/i\/api\/graphql\/[^/]+\/([^/]+)$/.exec(path) ??
    /^https:\/\/api\.x\.com\/graphql\/[^/]+\/([^/]+)$/.exec(path);
  const name = match?.[1];
  if (!name) return null;
  // Operation names are plain identifiers; decode defensively but NEVER throw —
  // a malformed `%` must not turn this classifier into an exception in the
  // interception path.
  let decoded: string;
  try {
    decoded = decodeURIComponent(name);
  } catch {
    decoded = name;
  }
  return OPERATION_ALIASES[decoded] ?? decoded;
}

// --- X's own URL grammar ----------------------------------------------------

/** X's web origin. Every Siraf URL check resolves against this one constant. */
export const X_ORIGIN = 'https://x.com';

/* THERE IS NO BEARER HERE, deliberately.
 *
 * X's GraphQL needs an `authorization` header, and the value used to be a
 * constant in this file. It had been truncated at the `=` — read as base64
 * padding when the token continues past it — so it was 60 characters of a
 * 104-character value, and every request it signed came back 401. The extension
 * reads it from X's own bundle at runtime instead (`lib/x-bearer`), for the
 * same reason a query id is never pinned (ADR-0013): it is X's to change, and a
 * pinned copy fails silently.
 */

/** The bookmarks timeline page — what Batch Backfill and Periodic Check open. */
export const X_BOOKMARKS_URL = `${X_ORIGIN}/i/bookmarks`;

/**
 * A permalink to a post from its id. X's `/i/web/status/<id>` form resolves for
 * any post without needing the author handle, which a cache-miss capture does
 * not have.
 */
export function postPermalink(sourceId: string): string {
  return `${X_ORIGIN}/i/web/status/${sourceId}`;
}

/**
 * Whether `url` is X's GraphQL endpoint for exactly `operation`.
 *
 * The security gate behind Active Replay and the Article fetch: only a real
 * x.com GraphQL URL for the expected operation may drive a credentialed
 * request, so a forged same-origin template cannot aim it at another origin
 * (`new URL` lets an absolute URL escape a base). Resolved against `X_ORIGIN`
 * so a RELATIVE request URL is accepted; an absolute non-x.com URL still fails
 * the hostname check.
 *
 * Built FROM the operation table rather than a literal, so a rename in
 * `X_OPERATIONS` moves this check with it.
 */
export function isGraphqlUrlFor(url: string, operation: string): boolean {
  return xGraphqlOperation(url) === operation;
}

/**
 * The operation name, but ONLY for a URL that is genuinely X's GraphQL endpoint
 * — `https://x.com/i/api/graphql/<id>/<Operation>` or
 * `https://api.x.com/graphql/<id>/<Operation>`. Returns null for anything
 * else.
 *
 * `operationFromUrl` alone matches on path shape and says nothing about origin,
 * so a request to `https://evil.example/i/api/graphql/abc/HomeTimeline` reads as
 * a perfectly good `HomeTimeline`. That is fine for classifying traffic Siraf
 * merely watches, and NOT fine for anything that becomes a request Siraf issues
 * with the reader's CSRF token attached — which is what a captured template is.
 */
export function xGraphqlOperation(url: string): string | null {
  try {
    const parsed = new URL(url, X_ORIGIN);
    if (parsed.protocol !== 'https:' || !X_GRAPHQL_HOSTS.has(parsed.hostname)) return null;
    return operationFromUrl(parsed.origin + parsed.pathname);
  } catch {
    return null;
  }
}

/** The hosts X's web client sends GraphQL to: its own origin, and since
 *  December 2026 `api.x.com`. */
const X_GRAPHQL_HOSTS: ReadonlySet<string> = new Set(['x.com', 'api.x.com']);

/** Whether `url` is X's own GraphQL endpoint, whatever the operation. */
export function isXGraphqlUrl(url: string): boolean {
  return xGraphqlOperation(url) !== null;
}

// --- X's GraphQL error taxonomy ---------------------------------------------

/**
 * The error codes X returns in an `errors[]` body, grouped by what Siraf must
 * do about them. X routinely answers HTTP 200 with these, so a status-only
 * check misses them entirely.
 *
 * Part of the X vocabulary — the same axis as operation names and field paths —
 * so a change in X's taxonomy is one edit here, not a hunt through the
 * extension.
 */
export const X_ERROR_CODES = {
  /** Rate limited — X asking for patience. Back off and retry. */
  rateLimit: [88],
  /** Auth / suspended / expired token — the session is gone. Stop. */
  auth: [32, 64, 89, 99],
  /** Account locked; X wants a challenge solved. Stop, never retry into it. */
  challenge: [326],
} as const;
