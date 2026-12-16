// The Article body queue (ADR-0053) — the one place Siraf ISSUES X traffic
// rather than observing it, so the account-safety behaviour is what's tested:
// batching, pacing, back-off, and stopping when X pushes back.
//
// Pure module with fetch/clock/idle injected, mirroring replay.test.ts — no
// chrome.*, no network, no timers.
import { describe, it, expect } from 'bun:test';

import { createArticleQueue, articleFetchUrl } from '../lib/article-queue';
import { ARTICLE_BATCH_SIZE } from '../lib/routes/x';

const TEMPLATE = {
  url: 'https://x.com/i/api/graphql/abc123/Bookmarks?variables=%7B%7D&features=%7B%7D',
  headers: { authorization: 'Bearer xyz', 'x-csrf-token': 'ct0' },
};

/** A fetcher that records the id batches it was asked for. */
function recorder(
  reply: (ids: string[]) => { status: number; body: unknown } = () => ({
    status: 200,
    body: { data: { tweetResults: [] } },
  }),
) {
  const batches: string[][] = [];
  return {
    batches,
    fetchBatch: async (_url: string, ids: string[]) => {
      batches.push(ids);
      return reply(ids);
    },
  };
}

function queue(over: Partial<Parameters<typeof createArticleQueue>[0]> = {}) {
  const rec = recorder();
  const sleeps: number[] = [];
  const q = createArticleQueue({
    template: () => TEMPLATE,
    fetchBatch: rec.fetchBatch,
    sleep: async (ms: number) => {
      sleeps.push(ms);
    },
    canRun: () => true,
    onArticles: () => {},
    ...over,
  });
  return { q, rec, sleeps };
}

describe('articleFetchUrl', () => {
  it('asks the batched operation, not the bookmarks one', () => {
    const url = articleFetchUrl(TEMPLATE.url, ['1', '2']);
    expect(url).toContain('/TweetResultsByRestIds');
    expect(url).not.toContain('/Bookmarks');
  });

  it('carries the ids it was given', () => {
    const url = articleFetchUrl(TEMPLATE.url, ['111', '222']);
    const variables = JSON.parse(
      decodeURIComponent(/variables=([^&]+)/.exec(url)![1]!),
    ) as { tweetIds: string[] };
    expect(variables.tweetIds).toEqual(['111', '222']);
  });

  it('turns on the plain-text toggle X leaves off', () => {
    const url = articleFetchUrl(TEMPLATE.url, ['1']);
    const toggles = JSON.parse(
      decodeURIComponent(/fieldToggles=([^&]+)/.exec(url)![1]!),
    ) as Record<string, boolean>;
    expect(toggles.withArticlePlainText).toBe(true);
    expect(toggles.withArticleRichContentState).toBe(true);
  });

  it('keeps the query-id from the captured request rather than inventing one', () => {
    expect(articleFetchUrl(TEMPLATE.url, ['1'])).toContain('/graphql/abc123/');
  });
});

describe('createArticleQueue — batching', () => {
  it('does nothing when nothing is queued', async () => {
    const { q, rec } = queue();
    await q.drain();
    expect(rec.batches).toEqual([]);
  });

  it('sends one call for a batch-sized run', async () => {
    const { q, rec } = queue();
    q.enqueue(['1', '2', '3', '4']);
    await q.drain();
    expect(rec.batches).toEqual([['1', '2', '3', '4']]);
  });

  it('splits a long queue into batches', async () => {
    const { q, rec } = queue();
    q.enqueue(['1', '2', '3', '4', '5', '6']);
    await q.drain();
    expect(rec.batches).toHaveLength(2);
    expect(rec.batches[0]).toHaveLength(ARTICLE_BATCH_SIZE);
    expect(rec.batches[1]).toEqual(['5', '6']);
  });

  it('never asks for the same article twice', async () => {
    const { q, rec } = queue();
    q.enqueue(['1', '2']);
    await q.drain();
    q.enqueue(['1', '2']);
    await q.drain();
    expect(rec.batches).toHaveLength(1);
  });

  it('ignores duplicates within a single enqueue', async () => {
    const { q, rec } = queue();
    q.enqueue(['1', '1', '2']);
    await q.drain();
    expect(rec.batches).toEqual([['1', '2']]);
  });
});

describe('createArticleQueue — pacing and account safety', () => {
  it('waits between batches', async () => {
    const { q, sleeps } = queue();
    q.enqueue(['1', '2', '3', '4', '5']);
    await q.drain();
    expect(sleeps.length).toBeGreaterThan(0);
    expect(sleeps.every((ms) => ms > 0)).toBe(true);
  });

  it('does not run while the tab is busy', async () => {
    const rec = recorder();
    const { q } = queue({ fetchBatch: rec.fetchBatch, canRun: () => false });
    q.enqueue(['1']);
    await q.drain();
    expect(rec.batches).toEqual([]);
  });

  it('keeps an article queued when it could not run, for the next drain', async () => {
    const rec = recorder();
    let idle = false;
    const { q } = queue({ fetchBatch: rec.fetchBatch, canRun: () => idle });
    q.enqueue(['1']);
    await q.drain();
    idle = true;
    await q.drain();
    expect(rec.batches).toEqual([['1']]);
  });

  it('backs off and stops the run when X rate-limits', async () => {
    const rec = recorder(() => ({ status: 429, body: {} }));
    const sleeps: number[] = [];
    const { q } = queue({
      fetchBatch: rec.fetchBatch,
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
    });
    q.enqueue(['1', '2', '3', '4', '5', '6', '7', '8']);
    await q.drain();
    expect(rec.batches).toHaveLength(1);
    expect(Math.max(...sleeps)).toBeGreaterThanOrEqual(30_000);
  });

  it('retries a rate-limited batch on the next drain rather than dropping it', async () => {
    let status = 429;
    const rec = recorder(() => ({ status, body: {} }));
    const { q } = queue({ fetchBatch: rec.fetchBatch });
    q.enqueue(['1']);
    await q.drain();
    status = 200;
    await q.drain();
    expect(rec.batches).toEqual([['1'], ['1']]);
  });

  it('stops for good when the account is signed out', async () => {
    const rec = recorder(() => ({ status: 401, body: {} }));
    const { q } = queue({ fetchBatch: rec.fetchBatch });
    q.enqueue(['1', '2', '3', '4', '5']);
    await q.drain();
    await q.drain();
    expect(rec.batches).toHaveLength(1);
  });

  it('stops for good on a challenge', async () => {
    const rec = recorder(() => ({ status: 403, body: {} }));
    const { q } = queue({ fetchBatch: rec.fetchBatch });
    q.enqueue(['1', '2', '3', '4', '5']);
    await q.drain();
    await q.drain();
    expect(rec.batches).toHaveLength(1);
  });

  it('does nothing at all without a captured request to model', async () => {
    const rec = recorder();
    const { q } = queue({ fetchBatch: rec.fetchBatch, template: () => null });
    q.enqueue(['1']);
    await q.drain();
    expect(rec.batches).toEqual([]);
  });
});

describe('createArticleQueue — what it hands downstream', () => {
  it('hands the batch response on raw — the app parses it (ADR-0061)', async () => {
    const parsed: unknown[] = [];
    const body = {
      data: {
        tweetResults: [
          {
            result: {
              __typename: 'Tweet',
              rest_id: '2070603243797844338',
              core: { user_results: { result: { core: { screen_name: 'sero' } } } },
              legacy: { id_str: '2070603243797844338', full_text: 'https://t.co/x' },
              article: {
                article_results: {
                  result: { rest_id: '55', title: 'Long Read', plain_text: 'the body' },
                },
              },
            },
          },
        ],
      },
    };
    const rec = recorder(() => ({ status: 200, body }));
    const { q } = queue({
      fetchBatch: rec.fetchBatch,
      onArticles: (raw) => parsed.push(raw),
    });
    q.enqueue(['2070603243797844338']);
    await q.drain();
    expect(parsed).toEqual([body]);
  });

  it('emits nothing for an empty response but still marks the ids done', async () => {
    const rec = recorder(() => ({ status: 200, body: { data: { tweetResults: [] } } }));
    const { q } = queue({ fetchBatch: rec.fetchBatch });
    q.enqueue(['1']);
    await q.drain();
    await q.drain();
    expect(rec.batches).toHaveLength(1);
  });
});

describe('createArticleQueue — threads share the queue', () => {
  it('asks TweetDetail for a conversation, one at a time', async () => {
    const rec = recorder();
    const urls: string[] = [];
    const q = createArticleQueue({
      template: () => TEMPLATE,
      fetchBatch: async (url: string, ids: string[]) => {
        urls.push(url);
        return rec.fetchBatch(url, ids);
      },
      sleep: async () => {},
      canRun: () => true,
      onArticles: () => {},
    });
    q.enqueue(['c1', 'c2'], 'thread');
    await q.drain();
    // One conversation per request — there is nothing to batch.
    expect(rec.batches).toEqual([['c1'], ['c2']]);
    expect(urls[0]).toContain('/TweetDetail');
    expect(urls[0]).toContain('focalTweetId');
  });

  it('hands a conversation back raw, not parsed', async () => {
    const body = { data: { threaded_conversation_with_injections_v2: {} } };
    const seen: { id: string; body: unknown }[] = [];
    const q = createArticleQueue({
      template: () => TEMPLATE,
      fetchBatch: async () => ({ status: 200, body }),
      sleep: async () => {},
      canRun: () => true,
      onArticles: () => {
        throw new Error('a conversation is not a batch of posts');
      },
      onConversation: (id, b) => {
        seen.push({ id, body: b });
        return true;
      },
    });
    q.enqueue(['c1'], 'thread');
    await q.drain();
    expect(seen).toEqual([{ id: 'c1', body }]);
  });

  it('will not ask for a conversation until it has seen a TweetDetail to model', async () => {
    // THE QUERY ID BELONGS TO THE OPERATION. Built on a `Bookmarks` template a
    // `TweetDetail` names an endpoint X does not serve — it answers, the answer
    // is not a conversation, and the thread silently never arrives. Pinning one
    // is what ADR-0013 forbids, so the only honest move is to wait.
    const rec = recorder();
    const q = createArticleQueue({
      template: (operation) => (operation === 'TweetDetail' ? TEMPLATE : null),
      fetchBatch: rec.fetchBatch,
      sleep: async () => {},
      canRun: () => true,
      onArticles: () => {},
    });
    q.enqueue(['a1'], 'article');
    await q.drain();
    expect(rec.batches).toEqual([]);
    // And it is KEPT, not burned: the drain that finally has a template asks.
    expect(q.pending).toBe(1);
  });

  it('models each kind on its own operation', async () => {
    const asked: string[] = [];
    const q = createArticleQueue({
      template: (operation) => ({
        url: `https://x.com/i/api/graphql/qid-${operation}/${operation}`,
        headers: TEMPLATE.headers,
      }),
      fetchBatch: async (url: string) => {
        asked.push(url);
        return { status: 200, body: {} };
      },
      sleep: async () => {},
      canRun: () => true,
      onArticles: () => {},
      onConversation: () => true,
    });
    q.enqueue(['c1'], 'thread');
    await q.drain();
    // The conversation's own query id, not whatever was intercepted last.
    expect(asked[0]).toContain('/qid-TweetDetail/TweetDetail');
  });

  it('asks again for a conversation it could not read', async () => {
    // A refused ask is not an answer. `seen` is what stops a second request, so
    // holding it after an unreadable response stranded the save for the rest of
    // the session with one part and nothing that would ever ask again.
    const rec = recorder(() => ({ status: 200, body: { errors: [{ message: 'nope' }] } }));
    let replies = 0;
    const q = createArticleQueue({
      template: () => TEMPLATE,
      fetchBatch: rec.fetchBatch,
      sleep: async () => {},
      canRun: () => true,
      onArticles: () => {},
      onConversation: () => {
        replies += 1;
        return false;
      },
    });
    q.enqueue(['c1'], 'thread');
    await q.drain();
    q.enqueue(['c1'], 'thread');
    await q.drain();
    expect(replies).toBe(2);
    expect(rec.batches).toEqual([['c1'], ['c1']]);
  });

  it('does not ask twice once the conversation has answered', async () => {
    // "This author posted once here" is a real answer — they replied to someone
    // else, or nobody continued — and must not be asked again.
    const rec = recorder();
    const q = createArticleQueue({
      template: () => TEMPLATE,
      fetchBatch: rec.fetchBatch,
      sleep: async () => {},
      canRun: () => true,
      onArticles: () => {},
      onConversation: () => true,
    });
    q.enqueue(['c1'], 'thread');
    await q.drain();
    q.enqueue(['c1'], 'thread');
    await q.drain();
    expect(rec.batches).toEqual([['c1']]);
  });

  it('the same id can be an article and a thread', async () => {
    const rec = recorder();
    const q = createArticleQueue({
      template: () => TEMPLATE,
      fetchBatch: rec.fetchBatch,
      sleep: async () => {},
      canRun: () => true,
      onArticles: () => {},
      onConversation: () => {},
    });
    q.enqueue(['x1'], 'article');
    q.enqueue(['x1'], 'thread');
    await q.drain();
    expect(rec.batches).toHaveLength(2);
  });

  it('one back-off covers both, which is the point of one queue', async () => {
    const rec = recorder(() => ({ status: 429, body: {} }));
    const sleeps: number[] = [];
    const q = createArticleQueue({
      template: () => TEMPLATE,
      fetchBatch: rec.fetchBatch,
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
      canRun: () => true,
      onArticles: () => {},
      onConversation: () => {},
    });
    q.enqueue(['c1'], 'thread');
    await q.drain();
    expect(rec.batches).toHaveLength(1);
    expect(Math.max(...sleeps)).toBeGreaterThanOrEqual(30_000);
  });
});

describe('createArticleQueue — single-flight', () => {
  // `drain` awaits a fetch and then a paced sleep. The caller drains on every
  // intercept and a page load is many intercepts, so without a guard a second
  // call walked into the same loop, spliced its own batch, and fired alongside
  // the first — N credentialed requests to X with none of the spacing this
  // module exists to impose (ADR-0014).
  it('concurrent drains are one run, not N parallel ones', async () => {
    let inFlight = 0;
    let peak = 0;
    const { q } = queue({
      fetchBatch: async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await Promise.resolve();
        inFlight -= 1;
        return { status: 200, body: {} };
      },
    });
    q.enqueue(['1', '2', '3', '4', '5', '6', '7', '8']);
    await Promise.all([q.drain(), q.drain(), q.drain()]);
    expect(peak).toBe(1);
    expect(q.pending).toBe(0);
  });

  it('the same promise is handed to every caller while one is running', async () => {
    const { q } = queue();
    q.enqueue(['1']);
    const a = q.drain();
    const b = q.drain();
    expect(a).toBe(b);
    await a;
  });

  it('a later drain still runs once the first has finished', async () => {
    const { q, rec } = queue();
    q.enqueue(['1']);
    await q.drain();
    expect(rec.batches).toHaveLength(1);
    q.enqueue(['2']);
    await q.drain();
    expect(rec.batches).toHaveLength(2); // the guard releases, it does not latch
  });
});
