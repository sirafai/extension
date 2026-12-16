// The shared X account-safety core (ADR-0014 / ADR-0035).
//
// Both X acquisition drivers — the shipped Passive Scroll reducer (backfill.ts)
// and the build-gated Active Replay loop (replay.ts) — page the Bookmarks
// timeline, dedup, detect the bottom, and back off on rate limits. That safety
// logic is the same, and carries the entire account-ban risk (ADR-0014), so it
// lives here ONCE instead of drifting between two copies.
//
// PURE + inert (no fetch, no chrome.*, no timers): safe for the store bundle to
// import (backfill needs it), so background.ts can share `isBookmarksUrl` without
// pulling in the replay fetch loop — the store build still dead-code-eliminates
// replay.ts itself (ADR-0035).

import { X_ERROR_CODES, X_OPERATIONS, isGraphqlUrlFor } from './routes/x';

// --- pace / back-off (ADR-0014) --------------------------------------------

/** A run of this many no-new-entry pages means the true bottom was reached. */
export const STAGNANT_LIMIT = 4;

/** First back-off delay on a rate-limit signal; doubles per attempt up to the cap. */
export const BACKOFF_BASE_MS = 30_000;
export const BACKOFF_MAX_MS = 5 * 60_000;

/**
 * The back-off delay for a 0-based attempt: `base · 2^attempt`, clamped to the
 * ceiling. Attempt 0 is the base delay; each retry doubles.
 */
export function nextBackoffMs(attempt: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** attempt, BACKOFF_MAX_MS);
}

// --- response classification (account safety, ADR-0014) ---------------------

// The codes themselves are X's vocabulary and live with the rest of it, in
// `routes/x`. What lives HERE is the policy: which code means back off,
// which means stop.
const RATE_LIMIT_CODES = new Set<number>(X_ERROR_CODES.rateLimit);
const AUTH_ERROR_CODES = new Set<number>(X_ERROR_CODES.auth);
const CHALLENGE_ERROR_CODES = new Set<number>(X_ERROR_CODES.challenge);

export type ResponseSignal = 'ok' | 'rate_limited' | 'signed_out' | 'challenge';

/**
 * Classify one X response for back-off / halt decisions, by HTTP status THEN
 * GraphQL error code. X routinely returns HTTP 200 with an `errors[]` body (code
 * 88 = rate limit, 326 = challenge, 32/64/89/99 = auth), so a status-only check
 * misses them — read the body too.
 */
export function classifyResponse(status: number, body: unknown): ResponseSignal {
  if (status === 429) return 'rate_limited';
  if (status === 401) return 'signed_out';

  const codes = graphqlErrorCodes(body);
  if (codes.some((c) => RATE_LIMIT_CODES.has(c))) return 'rate_limited';
  if (codes.some((c) => AUTH_ERROR_CODES.has(c))) return 'signed_out';
  if (codes.some((c) => CHALLENGE_ERROR_CODES.has(c))) return 'challenge';
  if (status === 403) return 'challenge'; // generic block / interstitial

  return 'ok';
}

function graphqlErrorCodes(body: unknown): number[] {
  if (typeof body !== 'object' || body === null) return [];
  const errors = (body as { errors?: unknown }).errors;
  if (!Array.isArray(errors)) return [];
  const codes: number[] = [];
  for (const error of errors) {
    if (typeof error === 'object' && error !== null) {
      const code = (error as { code?: unknown }).code;
      if (typeof code === 'number') codes.push(code);
    }
  }
  return codes;
}

// --- replay trust gate (ADR-0035) ------------------------------------------

/** The MAIN→ISOLATED postMessage tag carrying a harvested replay template. */
export const REPLAY_SOURCE = 'siraf-x-replay';

/**
 * Trust check: only X's GraphQL `Bookmarks` URL may drive a credentialed
 * background fetch, so a forged same-origin template can't point the request at
 * an arbitrary origin.
 *
 * The grammar lives in `routes/x` with the operation table it reads, so
 * renaming the operation moves this security check with it rather than leaving a
 * literal behind. What lives here is the naming — which operation the replay
 * path is allowed to drive.
 */
export function isBookmarksUrl(url: string): boolean {
  return isGraphqlUrlFor(url, X_OPERATIONS.bookmarks);
}
