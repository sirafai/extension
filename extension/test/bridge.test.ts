import { test, expect, describe } from 'bun:test';
import { BridgeReceiver, makeBridgeMessage } from '../lib/bridge';
import type { IncomingEvent, InterceptPayload } from '../lib/bridge';

const ORIGIN = 'https://x.com';
// Sentinel standing in for the page `window`; a valid event has source === win.
const win = { tag: 'window' };

const payload: InterceptPayload = {
  op: 'CreateBookmark',
  url: 'https://x.com/i/api/graphql/abc/CreateBookmark',
  status: 200,
  requestBody: '{"variables":{"tweet_id":"1"}}',
  responseBody: null,
};

function event(over: Partial<IncomingEvent>): IncomingEvent {
  return { data: makeBridgeMessage('n1', payload), origin: ORIGIN, source: win, ...over };
}

describe('BridgeReceiver — MAIN→ISOLATED guard', () => {
  test('accepts a same-frame, same-origin, nonce-tagged message', () => {
    const rx = new BridgeReceiver(ORIGIN, win);
    expect(rx.accept(event({}))).toEqual(payload);
  });

  test('rejects a message from a different frame (source mismatch)', () => {
    const rx = new BridgeReceiver(ORIGIN, win);
    expect(rx.accept(event({ source: { tag: 'iframe' } }))).toBeNull();
  });

  test('rejects a cross-origin message', () => {
    const rx = new BridgeReceiver(ORIGIN, win);
    expect(rx.accept(event({ origin: 'https://evil.example' }))).toBeNull();
  });

  test('rejects non-bridge data (missing source tag)', () => {
    const rx = new BridgeReceiver(ORIGIN, win);
    expect(rx.accept(event({ data: { hello: 'world' } }))).toBeNull();
    expect(rx.accept(event({ data: null }))).toBeNull();
    expect(rx.accept(event({ data: 'string' }))).toBeNull();
  });

  test('pins the first nonce and rejects a later, different nonce', () => {
    const rx = new BridgeReceiver(ORIGIN, win);
    // First message pins nonce "n1".
    expect(rx.accept(event({}))).toEqual(payload);
    // A second emitter with a different nonce is rejected...
    const other = makeBridgeMessage('n2', payload);
    expect(rx.accept(event({ data: other }))).toBeNull();
    // ...while the pinned nonce keeps working.
    expect(rx.accept(event({}))).toEqual(payload);
  });
});
