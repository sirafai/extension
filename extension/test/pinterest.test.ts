import { describe, expect, test } from 'bun:test';
import { classifyPath } from '../lib/routes/pinterest';
import type { QueueStore } from '../lib/offline-queue';

import {
  acceptArm,
  acceptTee,
  makeArm,
  makeTee,
  PINTEREST_ARM,
  resourceFromUrl,
} from '../lib/pinterest-bridge';
import { PinPool, pageCapture, POOL_MAX } from '../lib/pinterest-capture';
import { isPinterestEnabled, PINTEREST_KEY, setPinterestEnabled } from '../lib/pinterest-switch';


// The Pinterest source's extension side (ADR-0055): the switch, the tee protocol
// and what a click captures. Chrome-free; every fixture is invented.

const ORIGIN = 'https://www.pinterest.com';
/* Invented, and shaped only as far as this side looks: JSON. Reading the pins
   out of it is the app's (ADR-0061; apps/desktop/test/raw-capture.test.ts). */
const feed = { resource_response: { data: [{ type: 'pin', id: '1000000000000001' }] } };
const BODY = JSON.stringify(feed);
const board = classifyPath('/fixture_owner/fixture-board/');
const pinPage = classifyPath('/pin/1000000000000002/');

function memStore(): QueueStore {
  const map = new Map<string, unknown>();
  return {
    get: async <T>(key: string) => map.get(key) as T | undefined,
    set: async (key: string, value: unknown) => void map.set(key, value),
  };
}

describe('the switch', () => {
  test('is OFF by default and only exactly true turns it on', async () => {
    const store = memStore();
    expect(await isPinterestEnabled(store)).toBe(false);
    await store.set(PINTEREST_KEY, 'yes');
    expect(await isPinterestEnabled(store)).toBe(false);
    await setPinterestEnabled(store, true);
    expect(await isPinterestEnabled(store)).toBe(true);
    await setPinterestEnabled(store, false);
    expect(await isPinterestEnabled(store)).toBe(false);
  });
});

describe('resourceFromUrl', () => {
  test('names a same-origin resource request and nothing else', () => {
    expect(resourceFromUrl('/resource/BoardFeedResource/get/?source_url=%2Fu%2Fb%2F&data=%7B%7D', ORIGIN)).toBe('BoardFeedResource');
    expect(resourceFromUrl(`${ORIGIN}/resource/PinResource/get/`, ORIGIN)).toBe('PinResource');
    expect(resourceFromUrl('https://evil.example/resource/PinResource/get/', ORIGIN)).toBeNull();
    expect(resourceFromUrl('/resource/PinResource/create/', ORIGIN)).toBeNull();
    expect(resourceFromUrl('/resource/Pin/get/', ORIGIN)).toBeNull();
    expect(resourceFromUrl('/api/v3/thing', ORIGIN)).toBeNull();
    expect(resourceFromUrl('http://[bad', ORIGIN)).toBeNull();
  });
});

describe('the tee protocol', () => {
  const ev = (data: unknown, origin = ORIGIN, source: unknown = 'self') => ({ data, origin, source });

  test('accepts this frame and origin only', () => {
    const msg = makeTee({ resource: 'BoardFeedResource', status: 200, body: '{}' });
    expect(acceptTee(ev(msg), ORIGIN, 'self')).toEqual({ resource: 'BoardFeedResource', status: 200, body: '{}' });
    expect(acceptTee(ev(msg, 'https://evil.example'), ORIGIN, 'self')).toBeNull();
    expect(acceptTee(ev(msg, ORIGIN, 'iframe'), ORIGIN, 'self')).toBeNull();
    expect(acceptTee(ev({ source: 'other', payload: {} }), ORIGIN, 'self')).toBeNull();
    expect(acceptTee(ev({ source: msg.source, payload: { resource: 1, status: 200, body: '' } }), ORIGIN, 'self')).toBeNull();
    expect(acceptTee(ev(null), ORIGIN, 'self')).toBeNull();
  });

  test('the arm message turns the tee on and off, same guard', () => {
    expect(acceptArm(ev(makeArm(true)), ORIGIN, 'self')).toBe(true);
    expect(acceptArm(ev(makeArm(false)), ORIGIN, 'self')).toBe(false);
    expect(acceptArm(ev(makeArm(true), 'https://evil.example'), ORIGIN, 'self')).toBeNull();
    expect(acceptArm(ev({ source: PINTEREST_ARM, on: 'true' }), ORIGIN, 'self')).toBe(false);
    expect(acceptArm(ev({ source: 'x' }), ORIGIN, 'self')).toBeNull();
  });
});

describe('PinPool (raw responses, ADR-0061)', () => {
  test('keeps a feed that is the page\'s own, not a recommendation', () => {
    const pool = new PinPool();
    expect(pool.take(board, 'BoardContentRecommendationResource', 200, BODY)).toBe(false);
    expect(pool.take(board, 'BoardFeedResource', 200, BODY)).toBe(true);
    expect(pool.values()).toEqual([feed]);
  });

  test('ignores errors and non-JSON', () => {
    const pool = new PinPool();
    expect(pool.take(board, 'BoardFeedResource', 429, BODY)).toBe(false);
    expect(pool.take(board, 'BoardFeedResource', 200, 'not json')).toBe(false);
    expect(pool.values()).toEqual([]);
  });

  test('on a pin page only PinResource is the page', () => {
    const pool = new PinPool();
    expect(pool.take(pinPage, 'PinResource', 200, BODY)).toBe(true);
    expect(pool.take(pinPage, 'RelatedPinFeedResource', 200, BODY)).toBe(false);
  });

  test('is bounded', () => {
    const pool = new PinPool();
    for (let i = 0; i < POOL_MAX + 10; i += 1) pool.take(board, 'BoardFeedResource', 200, BODY);
    expect(pool.values()).toHaveLength(POOL_MAX);
  });

  test('clear() forgets the page', () => {
    const pool = new PinPool();
    pool.take(board, 'BoardFeedResource', 200, BODY);
    pool.clear();
    expect(pool.values()).toEqual([]);
  });
});

describe('pageCapture: what a click sends', () => {
  const card = (id: string) => ({ href: `/pin/${id}/`, src: `https://i.pinimg.com/236x/${id}.jpg`, alt: 'Invented alt' });
  const url = 'https://www.pinterest.com/fixture_owner/fixture-board/';

  test('the page, its own feeds and its cards, with the board name', () => {
    const pool = new PinPool();
    pool.take(board, 'BoardFeedResource', 200, BODY);
    const capture = pageCapture(board, pool, [card('7')], 'Fixture Board', url);
    expect(capture).toMatchObject({
      kind: 'raw',
      source: 'pinterest.page',
      url,
      payload: { responses: [feed], cards: [card('7')] },
      context: { page: board, heading: 'Fixture Board' },
    });
  });

  test('with an empty pool the visible cards still go (the safety net)', () => {
    expect(pageCapture(board, new PinPool(), [card('7')], undefined, url)?.payload).toEqual({ responses: [], cards: [card('7')] });
  });

  test('nothing at all, or a page that is not a pin, board or saved pins, sends nothing', () => {
    expect(pageCapture(board, new PinPool(), [], undefined, url)).toBeNull();
    expect(pageCapture(classifyPath('/search/pins/'), new PinPool(), [card('7')], undefined, url)).toBeNull();
  });
});
