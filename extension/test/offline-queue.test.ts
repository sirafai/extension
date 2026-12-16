import { test, expect, describe } from 'bun:test';
import { OfflineQueue } from '../lib/offline-queue';
import type { QueueStore } from '../lib/offline-queue';
import type { RawBookmark } from '@siraf/contracts';

/** In-memory fake store with genuinely async get/set (so interleaving is real). */
function memStore(): QueueStore {
  const map = new Map<string, unknown>();
  return {
    get: async <T>(key: string) => map.get(key) as T | undefined,
    set: async (key: string, value: unknown) => {
      map.set(key, value);
    },
  };
}

const bm = (id: string): RawBookmark => ({ platform: 'x', sourceId: id });

describe('OfflineQueue — enqueue / FIFO / size', () => {
  test('enqueues and reports size; peek returns oldest-first', async () => {
    const q = new OfflineQueue(memStore());
    await q.enqueue(bm('a'));
    await q.enqueue(bm('b'));
    expect(await q.size()).toBe(2);
    const chunk = await q.peek(10);
    expect(chunk.map((i) => (i.bookmark as RawBookmark).sourceId)).toEqual(['a', 'b']);
  });

  test('peek caps the chunk at maxItems (native-cap chunking)', async () => {
    const q = new OfflineQueue(memStore());
    for (const id of ['a', 'b', 'c', 'd']) await q.enqueue(bm(id));
    const chunk = await q.peek(2);
    expect(chunk.map((i) => (i.bookmark as RawBookmark).sourceId)).toEqual(['a', 'b']);
  });
});

describe('OfflineQueue — ack removes only after the desktop confirms', () => {
  test('ack removes the acked ids; un-acked items remain (interrupted flush)', async () => {
    const q = new OfflineQueue(memStore());
    for (const id of ['a', 'b', 'c']) await q.enqueue(bm(id));
    const chunk = await q.peek(2); // sent a + b
    await q.ack(chunk.map((i) => i.id)); // only a + b acked
    expect((await q.peek(10)).map((i) => (i.bookmark as RawBookmark).sourceId)).toEqual(['c']);
    expect(await q.size()).toBe(1);
  });

  test('an un-acked peeked item is still drainable later (at-least-once)', async () => {
    const q = new OfflineQueue(memStore());
    await q.enqueue(bm('a'));
    await q.peek(1); // "sent" but the port died before ack
    expect(await q.size()).toBe(1); // still queued
    const again = await q.peek(1);
    expect((again[0]?.bookmark as RawBookmark).sourceId).toBe('a');
  });
});

describe('OfflineQueue — overflow is drop-oldest and recorded', () => {
  test('past capacity it drops the oldest and surfaces the overflow', async () => {
    const q = new OfflineQueue(memStore(), 2);
    await q.enqueue(bm('a'));
    await q.enqueue(bm('b'));
    const r = await q.enqueue(bm('c')); // over cap → drop 'a'
    expect(r.overflowed).toBe(true);
    expect(r.droppedTotal).toBe(1);
    expect(await q.size()).toBe(2);
    expect((await q.peek(10)).map((i) => (i.bookmark as RawBookmark).sourceId)).toEqual(['b', 'c']);
  });

  test('droppedTotal accumulates across overflows and is never silent', async () => {
    const q = new OfflineQueue(memStore(), 1);
    await q.enqueue(bm('a'));
    await q.enqueue(bm('b')); // drop a
    const r = await q.enqueue(bm('c')); // drop b
    expect(r.droppedTotal).toBe(2);
    expect(await q.droppedTotal()).toBe(2);
  });
});

describe('OfflineQueue — concurrency safety', () => {
  test('concurrent enqueues do not clobber each other (serialized)', async () => {
    const q = new OfflineQueue(memStore());
    await Promise.all(['1', '2', '3', '4', '5'].map((id) => q.enqueue(bm(id))));
    expect(await q.size()).toBe(5);
    expect((await q.peek(10)).map((i) => (i.bookmark as RawBookmark).sourceId)).toEqual(['1', '2', '3', '4', '5']);
  });
});
