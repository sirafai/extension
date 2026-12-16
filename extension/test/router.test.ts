import { test, expect, describe } from 'bun:test';

import { createRouter } from '../lib/router';
import type { Routes } from '../lib/router';

// The reply protocol `chrome.runtime.onMessage` imposes is easy to break in a way
// nothing surfaces: forget to return `true`, or forget to call `sendResponse`, and
// the sender's promise hangs forever. That rule used to be hand-managed at seven
// branch points across two listeners; these are the tests that branch count made
// impractical.

/** Drive a router the way Chrome would, and report what came back. */
function send(routes: Routes, message: unknown, tabId?: number) {
  const router = createRouter(routes);
  let response: unknown;
  let replied = false;
  const kept = router(message, tabId === undefined ? {} : { tab: { id: tabId } }, (value) => {
    response = value;
    replied = true;
  });
  return { kept, response: () => response, replied: () => replied };
}

describe('createRouter — dispatch', () => {
  test('routes by type and answers with the handler’s value', () => {
    const { kept, response } = send({ 'a/b': () => ({ ok: true }) }, { type: 'a/b' });
    expect(kept).toBe(false); // sync answer — no need to hold the channel
    expect(response()).toEqual({ ok: true });
  });

  test('ignores a message with no type, and one with no handler', () => {
    expect(send({}, null).kept).toBe(false);
    expect(send({}, { type: 'unknown' }).replied()).toBe(false);
    expect(send({ 'a/b': () => 1 }, 'not an object').replied()).toBe(false);
  });

  test('a handler returning undefined is a notification: no reply, channel closed', () => {
    let ran = false;
    const { kept, replied } = send(
      {
        'a/b': () => {
          ran = true;
          return undefined;
        },
      },
      { type: 'a/b' },
    );
    expect(ran).toBe(true);
    expect(kept).toBe(false);
    expect(replied()).toBe(false);
  });

  test('passes the sending tab through, so a handler can check who asked', () => {
    const seen: Array<number | undefined> = [];
    send(
      {
        'a/b': (_m, sender) => {
          seen.push(sender.tabId);
          return undefined;
        },
      },
      { type: 'a/b' },
      42,
    );
    send(
      {
        'a/b': (_m, sender) => {
          seen.push(sender.tabId);
          return undefined;
        },
      },
      { type: 'a/b' },
    );
    expect(seen).toEqual([42, undefined]);
  });
});

describe('createRouter — the async reply channel', () => {
  test('holds the channel open for a promise, then answers', async () => {
    const { kept, response } = send(
      { 'a/b': async () => ({ imported: 3 }) },
      { type: 'a/b' },
    );
    expect(kept).toBe(true); // the bit that, if wrong, hangs the popup forever
    await Promise.resolve();
    await Promise.resolve();
    expect(response()).toEqual({ imported: 3 });
  });

  test('a rejected handler still answers, rather than leaving the sender waiting', async () => {
    const { kept, response, replied } = send(
      {
        'a/b': async () => {
          throw new Error('probe failed');
        },
      },
      { type: 'a/b' },
    );
    expect(kept).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(replied()).toBe(true);
    expect(response()).toBeUndefined();
  });

  test('a handler that throws synchronously still answers', () => {
    const { response, replied } = send(
      {
        'a/b': () => {
          throw new Error('boom');
        },
      },
      { type: 'a/b' },
    );
    expect(replied()).toBe(true);
    expect(response()).toBeUndefined();
  });
});

describe('createRouter — one table', () => {
  // The experimental Active-Replay block used to register a SECOND listener, and
  // both listeners handled `BACKFILL.cancel`. Correctness depended on Chrome
  // dispatching to every registered listener — undocumented and untested. One
  // table means one handler per type, and a later contributor overrides rather
  // than silently doubling up.
  test('a type has exactly one handler, and a later assignment replaces it', () => {
    const calls: string[] = [];
    const routes: Routes = {
      'a/cancel': () => {
        calls.push('first');
        return undefined;
      },
    };
    routes['a/cancel'] = () => {
      calls.push('second');
      return undefined;
    };
    send(routes, { type: 'a/cancel' });
    expect(calls).toEqual(['second']);
  });
});

describe('createRouter — a type is attacker-chosen text', () => {
  // `routes[type]` was an unguarded index into an object literal, so a message
  // typed `constructor` resolved to `Object` through the prototype chain and was
  // CALLED as a handler — replying with the sender's own message echoed back.
  test('an Object.prototype member is not a route', () => {
    for (const type of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__']) {
      const { kept, replied, response } = send({ 'a/b': () => 'real' }, { type });
      expect(kept).toBe(false);
      expect(replied()).toBe(false);
      expect(response()).toBeUndefined();
    }
  });

  test('a route genuinely named `constructor` still works', () => {
    const { response } = send({ constructor: () => 'mine' }, { type: 'constructor' });
    expect(response()).toBe('mine');
  });

  test('a non-function value on the table is not called', () => {
    const { replied } = send({ 'a/b': 42 } as unknown as Routes, { type: 'a/b' });
    expect(replied()).toBe(false);
  });
});
