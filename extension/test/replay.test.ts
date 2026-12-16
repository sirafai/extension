import { test, expect, describe } from 'bun:test';
import { buildReplayUrl, extractBottomCursor, isBookmarksUrl } from '../lib/replay';

describe('buildReplayUrl', () => {
  const base = `https://x.com/i/api/graphql/ABC/Bookmarks?variables=${encodeURIComponent(
    '{"count":20,"includePromotedContent":false}',
  )}&features=${encodeURIComponent('{"x":true}')}`;

  test('inserts the cursor into variables, preserving the rest + features', () => {
    const next = buildReplayUrl(base, 'CURSOR_1');
    const url = new URL(next);
    const vars = JSON.parse(url.searchParams.get('variables') ?? '{}');
    expect(vars).toEqual({ count: 20, includePromotedContent: false, cursor: 'CURSOR_1' });
    expect(url.searchParams.get('features')).toBe('{"x":true}');
  });

  test('omits the cursor on the first page', () => {
    const first = buildReplayUrl(base, undefined);
    const vars = JSON.parse(new URL(first).searchParams.get('variables') ?? '{}');
    expect('cursor' in vars).toBe(false);
  });
});

describe('isBookmarksUrl — only trust x.com GraphQL Bookmarks', () => {
  test('accepts a real Bookmarks endpoint (absolute or relative)', () => {
    expect(isBookmarksUrl('https://x.com/i/api/graphql/tUVliY/Bookmarks?variables=%7B%7D')).toBe(true);
    // X issues the request with a relative path — must still be accepted.
    expect(isBookmarksUrl('/i/api/graphql/tUVliY/Bookmarks?variables=%7B%7D')).toBe(true);
  });

  test('rejects a forged/other-origin or wrong-endpoint URL', () => {
    expect(isBookmarksUrl('https://evil.com/i/api/graphql/x/Bookmarks')).toBe(false);
    expect(isBookmarksUrl('https://x.com/i/api/graphql/x/CreateBookmark')).toBe(false);
    expect(isBookmarksUrl('http://x.com/i/api/graphql/x/Bookmarks')).toBe(false);
    expect(isBookmarksUrl('not a url')).toBe(false);
  });
});

describe('extractBottomCursor', () => {
  const body = {
    data: {
      bookmark_timeline_v2: {
        timeline: {
          instructions: [
            {
              type: 'TimelineAddEntries',
              entries: [
                { entryId: 'tweet-1', content: { itemContent: {} } },
                { entryId: 'cursor-top-9', content: { cursorType: 'Top', value: 'TOP' } },
                { entryId: 'cursor-bottom-9', content: { cursorType: 'Bottom', value: 'BOTTOM_CURSOR' } },
              ],
            },
          ],
        },
      },
    },
  };

  test('finds the cursor-bottom value', () => {
    expect(extractBottomCursor(body)).toBe('BOTTOM_CURSOR');
  });

  test('returns undefined when there is no bottom cursor (true bottom)', () => {
    expect(extractBottomCursor({ data: { x: { timeline: { instructions: [] } } } })).toBeUndefined();
  });
});
