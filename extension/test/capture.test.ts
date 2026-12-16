import { test, expect, describe } from 'bun:test';
import { interpretIntercept, tweetIdFromCreateBookmark } from '../lib/capture';
import { ResponseCache, findObject, platformOf, rawCapture, timelineTweetIds, tweetNode } from '../lib/raw-capture';

// A minimal real-shaped timeline body with one tweet entry.
const timelineBody = JSON.stringify({
  data: {
    home: {
      home_timeline_urt: {
        instructions: [
          {
            type: 'TimelineAddEntries',
            entries: [
              {
                entryId: 'tweet-42',
                content: {
                  itemContent: {
                    tweet_results: {
                      result: {
                        __typename: 'Tweet',
                        rest_id: '42',
                        core: { user_results: { result: { core: { name: 'A', screen_name: 'a' } } } },
                        legacy: { id_str: '42', full_text: 'hi' },
                      },
                    },
                  },
                },
              },
            ],
          },
        ],
      },
    },
  },
});

describe('tweetIdFromCreateBookmark', () => {
  test('reads variables.tweet_id', () => {
    expect(tweetIdFromCreateBookmark('{"variables":{"tweet_id":"1786"}}')).toBe('1786');
    // BookmarkAdd, X's 2026-12 name for it, spells the variable `tweetId`.
    expect(tweetIdFromCreateBookmark('{"queryId":"q","variables":{"tweetId":"2130"}}')).toBe('2130');
  });
  test('returns undefined for missing/empty/malformed input', () => {
    expect(tweetIdFromCreateBookmark(null)).toBeUndefined();
    expect(tweetIdFromCreateBookmark('{"variables":{}}')).toBeUndefined();
    expect(tweetIdFromCreateBookmark('not json')).toBeUndefined();
    expect(tweetIdFromCreateBookmark('{"variables":{"tweet_id":123}}')).toBeUndefined();
  });
});

describe('interpretIntercept (raw, ADR-0061)', () => {
  const NOW = 1_700_000_000_000;

  test('ignores un-bookmarking (append-only)', () => {
    const r = interpretIntercept(
      { op: 'DeleteBookmark', status: 200, requestBody: '{"variables":{"tweet_id":"1"}}', responseBody: null },
      new ResponseCache(),
    );
    expect(r).toEqual({ capture: null, captureId: null });
  });

  test('a response is kept for later lookups, parsed as JSON and nothing more', () => {
    const r = interpretIntercept({ op: 'HomeTimeline', status: 200, requestBody: null, responseBody: timelineBody }, new ResponseCache());
    expect(r.cacheBody).toEqual(JSON.parse(timelineBody));
    expect(r.capture).toBeNull();
  });

  test('a click on a post the tab has seen sends its node as the page received it', () => {
    const cache = new ResponseCache();
    cache.add(JSON.parse(timelineBody));
    const r = interpretIntercept(
      { op: 'CreateBookmark', status: 200, requestBody: '{"variables":{"tweet_id":"42"}}', responseBody: '{}' },
      cache,
      NOW,
    );
    expect(r.captureId).toBe('42');
    expect(r.capture).toMatchObject({ kind: 'raw', source: 'x.tweet', context: { tweetId: '42' }, capturedAt: NOW });
    expect((r.capture!.payload as { rest_id: string }).rest_id).toBe('42');
  });

  test('a click on a post the tab never saw sends just the id', () => {
    const r = interpretIntercept(
      { op: 'BookmarkAdd', status: 200, requestBody: '{"variables":{"tweetId":"77"}}', responseBody: '{}' },
      new ResponseCache(),
      NOW,
    );
    expect(r.capture).toMatchObject({ source: 'x.tweet', payload: null, context: { tweetId: '77' } });
  });

  test('a refused bookmark is not a capture', () => {
    const r = interpretIntercept(
      { op: 'CreateBookmark', status: 403, requestBody: '{"variables":{"tweet_id":"1"}}', responseBody: '{}' },
      new ResponseCache(),
    );
    expect(r.capture).toBeNull();
  });
});

describe('raw helpers: where things are, never what they say', () => {
  const body = JSON.parse(timelineBody);

  test('timeline entry ids, in order', () => {
    expect(timelineTweetIds(body)).toEqual(['42']);
  });

  test('a post node by its id; a user with the same number is not a post', () => {
    expect(tweetNode(body, '42')?.['rest_id']).toBe('42');
    expect(tweetNode({ user: { rest_id: '42', name: 'x' } }, '42')).toBeNull();
  });

  test('findObject walks arrays and objects depth-first', () => {
    expect(findObject([{ a: [{ b: 1 }] }], (n) => n['b'] === 1)).toEqual({ b: 1 });
  });

  test('the cache is bounded and answers from the newest response first', () => {
    const cache = new ResponseCache(2);
    cache.add({ id: 1, v: 'old' });
    cache.add({ id: 1, v: 'new' });
    cache.add({ other: true });
    expect(cache.size).toBe(2);
    expect(cache.find((n) => n['id'] === 1)?.['v']).toBe('new');
  });

  test('a raw capture names its platform by its source', () => {
    expect(platformOf(rawCapture('instagram.feed', {}))).toBe('instagram');
    expect(platformOf({ platform: 'chrome', sourceId: 'u' })).toBe('chrome');
  });
});
