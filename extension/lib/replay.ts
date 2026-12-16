// EXPERIMENTAL Active-Replay path (ADR-0035) — build-gated, default-off, and
// NEVER in the store bundle. The owner sideloads `wxt build --mode experimental`
// to battle-test it on a real account. Instead of synthetic-scrolling a tab, it
// replays the captured `Bookmarks` request from the background, following the
// cursor, reusing the #53 parser and the SW's queue/port downstream.
//
// Credentials: it harvests the `authorization` bearer + `x-csrf-token` (ct0) from
// the intercepted request headers and lets `host_permissions` send the auth cookie
// on the background fetch — so NO `cookies` permission is ever needed.
//
// This module is reached ONLY via a dynamic import inside `if (EXPERIMENTAL)`, so
// the store build dead-code-eliminates the import and this file never ships. The
// pure helpers below are also unit-tested directly (tests aren't shipped).

import { X_OPERATIONS } from './routes/x';
import { rawCapture, timelineTweetIds } from './raw-capture';
import type { RawCapture } from '@siraf/contracts';

import {
  classifyResponse,
  nextBackoffMs,
  isBookmarksUrl,
  REPLAY_SOURCE,
  STAGNANT_LIMIT,
} from './x-safety';

// The account-safety core + trust gate are shared with the shipped Passive Scroll
// driver (ADR-0035); re-exported so replay.test.ts and the content scripts keep a
// single import site instead of re-declaring these security-critical helpers.
export { isBookmarksUrl, REPLAY_SOURCE };

/** A grep-able marker so the firewall check can prove this code isn't in a build. */
export const REPLAY_SENTINEL = 'SIRAF_ACTIVE_REPLAY_a91f';

export interface ReplayTemplate {
  /** The original `Bookmarks` request URL (carries variables/features query). */
  url: string;
  /** The full (lowercased) request header set — replayed so X's API authorizes. */
  headers: Record<string, string>;
}

export interface ReplayTemplateMessage {
  source: typeof REPLAY_SOURCE;
  template: ReplayTemplate;
}

/**
 * The subset of captured headers safe + needed to replay: authorization,
 * content-type, accept, and every `x-*` header (x-csrf-token, the
 * x-client-transaction-id anti-automation token, x-twitter-*). Browser-forbidden
 * headers (cookie, origin, referer, user-agent, sec-*) are dropped — the browser
 * sets those itself, and `credentials: 'include'` sends the auth cookies.
 */
function replayHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === 'authorization' || lower === 'content-type' || lower === 'accept' || lower.startsWith('x-')) {
      out[lower] = value;
    }
  }
  return out;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getPath(node: unknown, path: readonly string[]): unknown {
  let current: unknown = node;
  for (const key of path) {
    if (!isObject(current)) return undefined;
    current = current[key];
  }
  return current;
}

/** Rebuild the `Bookmarks` URL with `variables.cursor` set for the next page. */
export function buildReplayUrl(originalUrl: string, cursor: string | undefined): string {
  const url = new URL(originalUrl, 'https://x.com');
  const raw = url.searchParams.get('variables');
  let variables: Record<string, unknown> = {};
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isObject(parsed)) variables = parsed;
    } catch {
      /* keep {} */
    }
  }
  if (cursor) variables['cursor'] = cursor;
  else delete variables['cursor'];
  url.searchParams.set('variables', JSON.stringify(variables));
  return url.toString();
}

/** The bottom pagination cursor from a `Bookmarks` response, or `undefined` (bottom). */
export function extractBottomCursor(body: unknown): string | undefined {
  let found: string | undefined;
  const visit = (node: unknown): void => {
    if (found !== undefined) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!isObject(node)) return;
    const entryId = node['entryId'];
    if (typeof entryId === 'string' && entryId.startsWith('cursor-bottom-')) {
      const value = getPath(node, ['content', 'value']);
      if (typeof value === 'string' && value.length > 0) {
        found = value;
        return;
      }
    }
    for (const key of Object.keys(node)) visit(node[key]);
  };
  visit(body);
  return found;
}

// --- the experimental loop (glue; only runs in the experimental variant) -----

export interface ReplayDeps {
  template: ReplayTemplate;
  target: number | 'all';
  /** A page, raw, limited to the posts not forwarded yet (ADR-0061). */
  forward: (items: RawCapture[]) => void;
  onProgress: (imported: number) => void;
  shouldStop: () => boolean;
  /** Called during long waits to keep the MV3 service worker from idle-killing. */
  keepAlive: () => void;
}

export interface ReplayOutcome {
  imported: number;
  reason: 'bottom' | 'limit' | 'rate_limited' | 'blocked' | 'error' | 'network' | 'canceled';
}

const MAX_BACKOFF_ATTEMPTS = 5;

export async function runReplay(deps: ReplayDeps): Promise<ReplayOutcome> {
  console.debug('[siraf]', REPLAY_SENTINEL, 'starting active replay');
  if (!isBookmarksUrl(deps.template.url)) return { imported: 0, reason: 'error' };

  const seenIds = new Set<string>(); // in-run dedup (don't re-forward a page)
  const seenCursors = new Set<string>(); // stop if a cursor ever repeats
  let cursor: string | undefined;
  let stagnant = 0;
  let backoffAttempt = 0;
  let pages = 0;

  while (!deps.shouldStop()) {
    let response: Response;
    try {
      response = await fetch(buildReplayUrl(deps.template.url, cursor), {
        credentials: 'include', // host_permissions sends auth_token + ct0 cookies
        headers: replayHeaders(deps.template.headers),
      });
    } catch {
      return { imported: seenIds.size, reason: 'network' };
    }

    // Read the body first so the shared classifier can see X's GraphQL-level
    // signals: X routinely returns HTTP 200 with an errors[] carrying a rate-limit
    // (88) or challenge (326) code — a status-only check would sail past those.
    const body: unknown = await response.json().catch(() => undefined);
    const signal = classifyResponse(response.status, body);

    if (signal === 'rate_limited') {
      // Back off and RETRY the same cursor (replay is non-resumable, so we must
      // not give up and restart from the top, which would re-import everything).
      if (backoffAttempt >= MAX_BACKOFF_ATTEMPTS) return { imported: seenIds.size, reason: 'rate_limited' };
      const waitMs = nextBackoffMs(backoffAttempt);
      backoffAttempt += 1;
      // A long backoff with no fetch would let Chrome idle-kill the MV3 worker;
      // keepAlive pings an extension API to hold it open through the wait.
      if (await interruptibleSleep(waitMs, deps.shouldStop, deps.keepAlive)) {
        return { imported: seenIds.size, reason: 'canceled' };
      }
      continue;
    }
    if (signal === 'signed_out' || signal === 'challenge') return { imported: seenIds.size, reason: 'blocked' };
    if (!response.ok) return { imported: seenIds.size, reason: 'error' };
    backoffAttempt = 0;

    if (deps.shouldStop()) return { imported: seenIds.size, reason: 'canceled' }; // don't import past a cancel

    const fresh = timelineTweetIds(body).filter((id) => !seenIds.has(id));
    for (const id of fresh) seenIds.add(id);
    if (fresh.length > 0) {
      deps.forward([rawCapture('x.response', body, { op: X_OPERATIONS.bookmarks, context: { only: fresh } })]);
      deps.onProgress(seenIds.size);
      stagnant = 0;
    } else {
      stagnant += 1;
    }

    if (deps.target !== 'all' && seenIds.size >= deps.target) return { imported: seenIds.size, reason: 'limit' };
    if (stagnant >= STAGNANT_LIMIT) return { imported: seenIds.size, reason: 'bottom' };

    const next = extractBottomCursor(body);
    if (!next || seenCursors.has(next)) return { imported: seenIds.size, reason: 'bottom' };
    seenCursors.add(next);
    cursor = next;
    if ((pages += 1) > 2_000) return { imported: seenIds.size, reason: 'bottom' }; // safety bound
    if (await interruptibleSleep(2_000 + Math.random() * 2_000, deps.shouldStop, deps.keepAlive)) {
      return { imported: seenIds.size, reason: 'canceled' };
    }
  }
  return { imported: seenIds.size, reason: 'canceled' };
}

/**
 * Sleep that bails early when canceled and pings `keepAlive` every ~20s so a long
 * wait doesn't let Chrome idle-terminate the MV3 worker. Returns true if canceled.
 */
async function interruptibleSleep(
  ms: number,
  shouldStop: () => boolean,
  keepAlive?: () => void,
): Promise<boolean> {
  const step = 250;
  let sinceKeepAlive = 0;
  for (let waited = 0; waited < ms; waited += step) {
    if (shouldStop()) return true;
    if (keepAlive && (sinceKeepAlive += step) >= 20_000) {
      sinceKeepAlive = 0;
      keepAlive();
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(step, ms - waited)));
  }
  return shouldStop();
}
