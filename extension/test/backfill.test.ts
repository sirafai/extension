import { test, expect, describe } from 'bun:test';
import {
  backfillStep,
  initBackfillState,
  classifyResponse,
  scrollDelayMs,
  SCROLL_FLOOR_MS,
  WATCHDOG_MS,
  STAGNANT_LIMIT,
} from '../lib/backfill';
import type { BackfillState, BackfillEvent, BackfillResult } from '../lib/backfill';

/** A real-shaped Bookmarks timeline body carrying the given tweet ids. */
function bookmarksBody(ids: string[]): unknown {
  return {
    data: {
      bookmark_timeline_v2: {
        timeline: {
          instructions: [
            {
              type: 'TimelineAddEntries',
              entries: ids.map((id) => ({
                entryId: `tweet-${id}`,
                content: {
                  itemContent: {
                    tweet_results: {
                      result: {
                        __typename: 'Tweet',
                        rest_id: id,
                        core: { user_results: { result: { core: { name: 'U', screen_name: 'u' } } } },
                        legacy: { id_str: id, full_text: `tweet ${id}` },
                      },
                    },
                  },
                },
              })),
            },
          ],
        },
      },
    },
  };
}

/** The post ids a raw page was sent for (`context.only`) — what the app will keep. */
const sentIds = (r: BackfillResult): string[] => r.emit.flatMap((page) => (page.context?.['only'] as string[]) ?? []);

function resp(ids: string[], status = 200): BackfillEvent {
  return { type: 'response', op: 'Bookmarks', status, body: bookmarksBody(ids) };
}

/** Drive a sequence of events, returning the final result. */
function run(state: BackfillState, events: BackfillEvent[]): BackfillResult {
  let result: BackfillResult = { state, action: { type: 'wait' }, emit: [] };
  let s = state;
  for (const event of events) {
    result = backfillStep(s, event);
    s = result.state;
  }
  return result;
}

describe('backfillStep — content + progress', () => {
  test('emits new bookmarks and continues scrolling', () => {
    const r = backfillStep(initBackfillState('all'), resp(['1', '2', '3']));
    expect(r.action).toEqual({ type: 'scroll' });
    expect(sentIds(r)).toEqual(['1', '2', '3']);
    expect(r.state.imported).toBe(3);
    expect(r.state.scanned).toBe(3);
    expect(r.state.stagnant).toBe(0);
  });

  test('dedupes within the run — overlapping scroll pages emit only the new ids', () => {
    const r = run(initBackfillState('all'), [resp(['1', '2', '3']), resp(['2', '3', '4'])]);
    expect(sentIds(r)).toEqual(['4']);
    expect(r.state.imported).toBe(4);
    expect(r.state.scanned).toBe(6); // raw entries, repeats included
    expect(r.state.stagnant).toBe(0);
  });
});

describe('backfillStep — bottom detection', () => {
  test('stops at bottom after a run of stagnant batches', () => {
    const events = [resp(['1', '2'])];
    for (let i = 0; i < STAGNANT_LIMIT; i++) events.push(resp(['1', '2'])); // no new
    const r = run(initBackfillState('all'), events);
    expect(r.action).toEqual({ type: 'stop', reason: 'bottom' });
    expect(r.state.imported).toBe(2);
  });

  test('a productive batch resets the stagnant counter', () => {
    const r = run(initBackfillState('all'), [
      resp(['1']),
      resp(['1']), // stagnant 1
      resp(['1']), // stagnant 2
      resp(['2']), // new → reset
    ]);
    expect(r.state.stagnant).toBe(0);
    expect(r.action).toEqual({ type: 'scroll' });
  });

  test('watchdog: no new entries for WATCHDOG_MS stops at bottom', () => {
    const r = backfillStep(initBackfillState('all'), { type: 'tick', elapsedMs: WATCHDOG_MS });
    expect(r.action).toEqual({ type: 'stop', reason: 'bottom' });
  });
});

describe('backfillStep — bounded vs all', () => {
  test('bounded count stops at the limit, newest-first, without overshooting', () => {
    const r = backfillStep(initBackfillState(2), resp(['1', '2', '3']));
    expect(r.action).toEqual({ type: 'stop', reason: 'limit' });
    expect(sentIds(r)).toEqual(['1', '2']); // trimmed to 2
    expect(r.state.imported).toBe(2);
    expect(r.state.scanned).toBe(3); // still counted all it saw
  });

  test('bounded count spanning multiple batches stops exactly at the count', () => {
    const r = run(initBackfillState(3), [resp(['1', '2']), resp(['3', '4'])]);
    expect(r.action).toEqual({ type: 'stop', reason: 'limit' });
    expect(r.state.imported).toBe(3);
  });

  test('"all" never stops on a limit — only bottom', () => {
    const events = [resp(['1', '2', '3', '4', '5'])];
    for (let i = 0; i < STAGNANT_LIMIT; i++) events.push(resp(['1']));
    const r = run(initBackfillState('all'), events);
    expect(r.action).toEqual({ type: 'stop', reason: 'bottom' });
    expect(r.state.imported).toBe(5);
  });
});

describe('backfillStep — account safety (ADR-0014)', () => {
  test('429 pauses with exponential back-off', () => {
    const r = backfillStep(initBackfillState('all'), resp([], 429));
    expect(r.action).toEqual({ type: 'pause', backoffMs: 30_000 });
    expect(r.state.status).toBe('paused');
  });

  test('GraphQL rate-limit code 88 pauses', () => {
    const r = backfillStep(initBackfillState('all'), {
      type: 'response',
      op: 'Bookmarks',
      status: 200,
      body: { errors: [{ code: 88, message: 'Rate limit exceeded' }] },
    });
    expect(r.action.type).toBe('pause');
  });

  test('back-off grows exponentially across consecutive rate-limits', () => {
    const r = run(initBackfillState('all'), [resp([], 429), { type: 'tick', elapsedMs: 30_000 }, resp([], 429)]);
    expect(r.action).toEqual({ type: 'pause', backoffMs: 60_000 });
  });

  test('a tick past the pause window resumes scrolling', () => {
    const paused = backfillStep(initBackfillState('all'), resp([], 429)).state;
    const r = backfillStep(paused, { type: 'tick', elapsedMs: 30_000 });
    expect(r.action).toEqual({ type: 'scroll' });
    expect(r.state.status).toBe('running');
  });

  test('a challenge (403 / locked code) hard-halts', () => {
    expect(backfillStep(initBackfillState('all'), resp([], 403)).action).toEqual({
      type: 'stop',
      reason: 'challenge',
    });
    const locked = backfillStep(initBackfillState('all'), {
      type: 'response',
      op: 'Bookmarks',
      status: 200,
      body: { errors: [{ code: 326 }] },
    });
    expect(locked.action).toEqual({ type: 'stop', reason: 'challenge' });
  });

  test('a signed-out session stops with the signed_out outcome', () => {
    expect(backfillStep(initBackfillState('all'), resp([], 401)).action).toEqual({
      type: 'stop',
      reason: 'signed_out',
    });
    const authErr = backfillStep(initBackfillState('all'), {
      type: 'response',
      op: 'Bookmarks',
      status: 200,
      body: { errors: [{ code: 32 }] },
    });
    expect(authErr.action).toEqual({ type: 'stop', reason: 'signed_out' });
  });
});

describe('backfillStep — cancel + terminal', () => {
  test('cancel stops gracefully, keeping imported-so-far', () => {
    const after = backfillStep(initBackfillState('all'), resp(['1', '2'])).state;
    const r = backfillStep(after, { type: 'cancel' });
    expect(r.action).toEqual({ type: 'stop', reason: 'canceled' });
    expect(r.state.imported).toBe(2);
  });

  test('a done machine ignores further events', () => {
    const done = backfillStep(initBackfillState(1), resp(['1'])).state; // hit limit
    expect(done.status).toBe('done');
    const r = backfillStep(done, resp(['2', '3']));
    expect(r.emit).toEqual([]);
    expect(r.action.type).toBe('stop');
  });
});

describe('classifyResponse', () => {
  test('maps statuses and GraphQL codes to signals', () => {
    expect(classifyResponse(429, {})).toBe('rate_limited');
    expect(classifyResponse(401, {})).toBe('signed_out');
    expect(classifyResponse(403, {})).toBe('challenge');
    expect(classifyResponse(200, { errors: [{ code: 88 }] })).toBe('rate_limited');
    expect(classifyResponse(200, { errors: [{ code: 32 }] })).toBe('signed_out');
    expect(classifyResponse(200, { errors: [{ code: 326 }] })).toBe('challenge');
    expect(classifyResponse(200, {})).toBe('ok');
  });
});

describe('scrollDelayMs — pace knob hard floor (ADR-0014)', () => {
  test('never returns below the hard floor, even with min jitter or an unsafe base', () => {
    expect(scrollDelayMs(SCROLL_FLOOR_MS, 0.4, () => 0)).toBeGreaterThanOrEqual(SCROLL_FLOOR_MS);
    expect(scrollDelayMs(100, 0.9, () => 0)).toBeGreaterThanOrEqual(SCROLL_FLOOR_MS); // base clamped up
    expect(scrollDelayMs(5_000, 0.4, () => 1)).toBe(7_000); // +jitter
    expect(scrollDelayMs(2_500, 0.4, () => 0.5)).toBe(2_500); // mid jitter = no offset
  });
});
