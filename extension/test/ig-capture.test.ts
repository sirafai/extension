// What a teed Instagram response means (ADR-0054), raw since ADR-0061: the
// saved feed and a Save click go to the app as the page received them.
import { describe, expect, test } from 'bun:test';

import { FeedClock, interpretInstagram } from '../lib/ig-capture';
import { ResponseCache } from '../lib/raw-capture';

const NOW = Date.UTC(2026, 11, 16, 12);
const FEED = 'https://www.instagram.com/api/v1/feed/saved/posts/';
const NEXT = `${FEED}?max_id=abc`;
// A stand-in shaped like the saved feed: what matters here is only that it is JSON.
const page = JSON.stringify({ items: [{ media: { pk: '3100', code: 'C1' } }], more_available: true });
const feedInput = (url: string, status = 200) => ({ op: 'saved-feed', url, status, responseBody: page });

describe('the saved feed', () => {
  test('a page goes on raw, numbered from when the feed was opened', () => {
    const clock = new FeedClock();
    const first = interpretInstagram(feedInput(FEED), new ResponseCache(), clock, NOW);
    expect(first.deliver).toMatchObject({ kind: 'raw', source: 'instagram.feed', context: { feedStartedAt: NOW, page: 0 } });
    expect(first.deliver!.payload).toEqual(JSON.parse(page));
    const second = interpretInstagram(feedInput(NEXT), new ResponseCache(), clock, NOW + 5000);
    expect(second.deliver!.context).toEqual({ feedStartedAt: NOW, page: 1 });
  });

  test('opening the feed again starts the count again', () => {
    const clock = new FeedClock();
    interpretInstagram(feedInput(FEED), new ResponseCache(), clock, NOW);
    const again = interpretInstagram(feedInput(FEED), new ResponseCache(), clock, NOW + 60_000);
    expect(again.deliver!.context).toEqual({ feedStartedAt: NOW + 60_000, page: 0 });
  });

  test('a later page with no first page seen carries no clock', () => {
    expect(interpretInstagram(feedInput(NEXT), new ResponseCache(), new FeedClock(), NOW).deliver!.context).toBeUndefined();
  });

  test('refused or unreadable responses are nothing', () => {
    expect(interpretInstagram(feedInput(FEED, 429), new ResponseCache(), new FeedClock(), NOW).deliver).toBeNull();
    expect(
      interpretInstagram({ op: 'saved-feed', url: FEED, status: 200, responseBody: '<html>' }, new ResponseCache(), new FeedClock(), NOW)
        .deliver,
    ).toBeNull();
  });

  test('a page from another site is ignored', () => {
    expect(
      interpretInstagram({ op: 'saved-feed', url: 'https://evil.example/api/v1/feed/saved/posts/', status: 200, responseBody: page }, new ResponseCache(), new FeedClock(), NOW)
        .deliver,
    ).toBeNull();
  });
});

describe('a Save click', () => {
  const save = 'https://www.instagram.com/api/v1/web/save/3100_77/save/';

  test('sends the post’s node when the tab saw it (a post has a code; the account of the same number does not)', () => {
    const cache = new ResponseCache();
    const media = interpretInstagram(
      { op: 'media', url: 'https://www.instagram.com/api/v1/feed/timeline/', status: 200, responseBody: JSON.stringify({ user: { pk: '3100' }, item: { pk: '3100', code: 'C1' } }) },
      cache,
      new FeedClock(),
      NOW,
    );
    expect(media.deliver).toBeNull();
    cache.add(media.cacheBody);
    const click = interpretInstagram({ op: 'save', url: save, status: 200, responseBody: null }, cache, new FeedClock(), NOW);
    expect(click.deliver).toMatchObject({ source: 'instagram.save', payload: { pk: '3100', code: 'C1' }, context: { mediaId: '3100' }, capturedAt: NOW });
  });

  test('sends just the id when it did not', () => {
    const click = interpretInstagram({ op: 'save', url: save, status: 200, responseBody: null }, new ResponseCache(), new FeedClock(), NOW);
    expect(click.deliver).toMatchObject({ source: 'instagram.save', payload: null, context: { mediaId: '3100' } });
  });
});
