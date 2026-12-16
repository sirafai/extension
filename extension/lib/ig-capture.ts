// What one teed Instagram response means (ADR-0054). Pure: the orchestrator
// hands in the request's kind, its URL and the response, and acts on the answer.
//
// RAW, NOT PARSED (ADR-0061): a saved-feed page goes to the app as it came; a
// Save click goes as the post's node from the responses this tab has seen (or
// as just its id). The app's adapters read them.

import type { RawCapture } from '@siraf/contracts';

import { classifyInstagramRequest, isInstagramUrl } from './routes/instagram';
import { parseJson, rawCapture, type ResponseCache } from './raw-capture';

export interface InstagramInput {
  op: string;
  url: string;
  status: number;
  responseBody: string | null;
}

export interface InstagramResult {
  /** A response to keep for a later Save click's lookup. */
  cacheBody?: unknown;
  /** What to send. */
  deliver: RawCapture | null;
}

const NOTHING: InstagramResult = { deliver: null };

/**
 * The saved feed carries no save time, and it is newest first. The app numbers
 * its posts from when the reader opened it; this says when that was and which
 * page this is, so a later page sorts after an earlier one.
 */
export class FeedClock {
  private base: number | null = null;
  private page = 0;

  start(now: number): void {
    this.base = now;
    this.page = 0;
  }

  next(): Record<string, number> {
    if (this.base === null) return {};
    const context = { feedStartedAt: this.base, page: this.page };
    this.page += 1;
    return context;
  }
}

function isFirstPage(url: string): boolean {
  try {
    return !new URL(url, 'https://www.instagram.com').searchParams.has('max_id');
  } catch {
    return false;
  }
}

export function interpretInstagram(input: InstagramInput, cache: ResponseCache, clock: FeedClock, now: number): InstagramResult {
  const { op, url, status, responseBody } = input;
  if (!isInstagramUrl(url)) return NOTHING;
  if (status < 200 || status >= 300) return NOTHING;

  if (op === 'save') {
    const request = classifyInstagramRequest(url, 'POST');
    if (request?.kind !== 'save' || !request.mediaId) return NOTHING;
    const pk = request.mediaId.split('_')[0]!;
    // The post's own node, if this tab saw it: the object with that `pk` that is
    // a post (it has a `code`), not the account of the same number.
    const node = cache.find((candidate) => String(candidate['pk']) === pk && 'code' in candidate);
    return { deliver: rawCapture('instagram.save', node, { url, context: { mediaId: request.mediaId }, capturedAt: now }) };
  }

  const json = parseJson(responseBody);
  if (json === undefined) return NOTHING;

  if (op === 'saved-feed') {
    if (isFirstPage(url)) clock.start(now);
    const context = clock.next();
    const dated = Object.keys(context).length > 0 ? { context } : {};
    return { cacheBody: json, deliver: rawCapture('instagram.feed', json, { url, ...dated, capturedAt: now }) };
  }
  if (op === 'media') return { cacheBody: json, deliver: null };
  return NOTHING;
}
