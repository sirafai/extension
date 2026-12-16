import { test, expect, describe } from 'bun:test';
import {
  classifyResponse,
  nextBackoffMs,
  isBookmarksUrl,
  STAGNANT_LIMIT,
  BACKOFF_BASE_MS,
  BACKOFF_MAX_MS,
} from '../lib/x-safety';

describe('classifyResponse — account-safety signal from one X response', () => {
  test('HTTP 429 is a rate-limit', () => {
    expect(classifyResponse(429, {})).toBe('rate_limited');
  });

  test('HTTP 401 is signed-out', () => {
    expect(classifyResponse(401, {})).toBe('signed_out');
  });

  test('a GraphQL rate-limit code (88) on an HTTP 200 is a rate-limit', () => {
    // X returns 200 with an errors[] carrying code 88 — a status-only check misses it.
    expect(classifyResponse(200, { errors: [{ code: 88 }] })).toBe('rate_limited');
  });

  test('a GraphQL auth code (32) is signed-out', () => {
    expect(classifyResponse(200, { errors: [{ code: 32 }] })).toBe('signed_out');
  });

  test('a GraphQL challenge code (326) is a challenge', () => {
    expect(classifyResponse(200, { errors: [{ code: 326 }] })).toBe('challenge');
  });

  test('HTTP 403 with no codes is a challenge', () => {
    expect(classifyResponse(403, {})).toBe('challenge');
  });

  test('a clean 200 is ok', () => {
    expect(classifyResponse(200, { data: {} })).toBe('ok');
  });
});

describe('nextBackoffMs — exponential ladder with a hard ceiling', () => {
  test('attempt 0 is the base delay', () => {
    expect(nextBackoffMs(0)).toBe(BACKOFF_BASE_MS);
  });

  test('doubles each attempt', () => {
    expect(nextBackoffMs(1)).toBe(BACKOFF_BASE_MS * 2);
    expect(nextBackoffMs(2)).toBe(BACKOFF_BASE_MS * 4);
  });

  test('never exceeds the ceiling', () => {
    expect(nextBackoffMs(100)).toBe(BACKOFF_MAX_MS);
  });
});

describe('isBookmarksUrl — the credentialed-fetch trust gate', () => {
  test('accepts an x.com GraphQL Bookmarks URL (absolute or relative)', () => {
    expect(isBookmarksUrl('https://x.com/i/api/graphql/ABC/Bookmarks')).toBe(true);
    expect(isBookmarksUrl('/i/api/graphql/ABC/Bookmarks?variables=%7B%7D')).toBe(true);
  });

  test('rejects a foreign origin, wrong path, or non-https', () => {
    expect(isBookmarksUrl('https://evil.com/i/api/graphql/ABC/Bookmarks')).toBe(false);
    expect(isBookmarksUrl('https://x.com/i/api/graphql/ABC/CreateTweet')).toBe(false);
    expect(isBookmarksUrl('http://x.com/i/api/graphql/ABC/Bookmarks')).toBe(false);
    expect(isBookmarksUrl('not a url')).toBe(false);
  });
});

describe('shared constants have a single home', () => {
  test('STAGNANT_LIMIT is defined once', () => {
    expect(STAGNANT_LIMIT).toBeGreaterThan(0);
  });
});
