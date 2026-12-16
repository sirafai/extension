// The pure decision the ISOLATED orchestrator makes for one intercepted GraphQL
// event. Side effects (cache writes, SW send, toast) belong to the caller.
//
// RAW, NOT PARSED (ADR-0061): a bookmark click becomes the post's node as the
// page itself received it, found by id in the responses the tab has seen; the
// app parses it. Every other response is kept, raw, for that lookup.

import { X_OPERATIONS } from './routes/x';
import { parseJson, rawCapture, tweetNode, type ResponseCache } from './raw-capture';
import type { RawCapture } from '@siraf/contracts';

export interface InterpretResult {
  /** A response to keep for later lookups (parsed JSON), if any. */
  cacheBody?: unknown;
  /** A real-time capture to forward to the SW (a `CreateBookmark` trigger). */
  capture: RawCapture | null;
  /** The id that capture is about. */
  captureId: string | null;
}

/** The fields of an intercept the decision needs (a subset of `InterceptPayload`). */
export interface InterceptInput {
  op: string;
  status: number;
  requestBody: string | null;
  responseBody: string | null;
}

/** Extract the bookmarked tweet id from a `CreateBookmark` request body. */
export function tweetIdFromCreateBookmark(requestBody: string | null): string | undefined {
  if (!requestBody) return undefined;
  try {
    const parsed: unknown = JSON.parse(requestBody);
    const variables = (parsed as { variables?: { tweet_id?: unknown; tweetId?: unknown } }).variables;
    // `tweet_id` for CreateBookmark; `tweetId` for BookmarkAdd (2026-12).
    const id = variables?.tweet_id ?? variables?.tweetId;
    return typeof id === 'string' && id.length > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

const NOTHING: InterpretResult = { capture: null, captureId: null };

/**
 * Decide what an intercepted GraphQL event means:
 *  - un-bookmarking → ignored (ingestion is append-only).
 *  - `CreateBookmark` 2xx → a capture: the post's cached node, or null when the
 *    tab never saw it (the app then saves the id and its permalink; identity
 *    dedup reconciles a richer copy later).
 *  - anything else → a response to keep for later lookups.
 */
export function interpretIntercept(input: InterceptInput, cache: ResponseCache, now: number = Date.now()): InterpretResult {
  const { op, status, requestBody, responseBody } = input;

  if (op === X_OPERATIONS.deleteBookmark || op === X_OPERATIONS.bookmarkRemove || op === X_OPERATIONS.bookmarkDelete) {
    return NOTHING;
  }

  if (op === X_OPERATIONS.createBookmark || op === X_OPERATIONS.bookmarkAdd) {
    if (status < 200 || status >= 300) return NOTHING;
    const id = tweetIdFromCreateBookmark(requestBody);
    if (!id) return NOTHING;
    const node = cache.find((candidate) => tweetNode(candidate, id) === candidate);
    return {
      capture: rawCapture('x.tweet', node, { op, context: { tweetId: id }, capturedAt: now }),
      captureId: id,
    };
  }

  const body = parseJson(responseBody);
  if (body === undefined || status < 200 || status >= 300) return NOTHING;
  return { cacheBody: body, capture: null, captureId: null };
}
