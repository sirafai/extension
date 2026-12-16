// Durable offline queue for captures the desktop couldn't receive (ADR-0026).
// At-least-once, FIFO, drop-oldest on overflow (never silent), per-item ack on
// drain — re-sends are harmless because identity dedup (S8) is idempotent.
//
// The persistence is behind a tiny `QueueStore` so the logic unit-tests against an
// in-memory fake (seam ②); the SW supplies a `chrome.storage.local` store, with
// IndexedDB as the documented escape hatch if the JSON value ever gets too big.

import type { CaptureItem } from './raw-capture';

/** The minimal async key/value persistence the queue needs. */
export interface QueueStore {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
}

export interface QueuedItem {
  id: number;
  bookmark: CaptureItem;
}

export interface EnqueueResult {
  size: number;
  /** True when this enqueue pushed the queue past capacity and dropped oldest. */
  overflowed: boolean;
  /** Cumulative dropped count (the recorded overflow marker — never silent). */
  droppedTotal: number;
}

const QUEUE_KEY = 'siraf:queue';
const SEQ_KEY = 'siraf:queue:seq';
const DROPPED_KEY = 'siraf:queue:dropped';

export class OfflineQueue {
  // Serializes all store mutations: chrome.storage get→set is async, so two
  // concurrent enqueues would otherwise read the same array and clobber a write.
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly store: QueueStore,
    private readonly capacity = 1_000,
  ) {}

  /** Append a capture; drop oldest past capacity and surface the overflow. */
  enqueue(bookmark: CaptureItem): Promise<EnqueueResult> {
    return this.run(async () => {
      const items = await this.read();
      items.push({ id: await this.nextId(), bookmark });

      let dropped = 0;
      while (items.length > this.capacity) {
        items.shift(); // drop-oldest (FIFO)
        dropped += 1;
      }
      await this.store.set(QUEUE_KEY, items);

      let droppedTotal = (await this.store.get<number>(DROPPED_KEY)) ?? 0;
      if (dropped > 0) {
        droppedTotal += dropped;
        await this.store.set(DROPPED_KEY, droppedTotal);
      }
      return { size: items.length, overflowed: dropped > 0, droppedTotal };
    });
  }

  /** The oldest up-to-`maxItems` items (a drain chunk) — NOT removed until acked. */
  peek(maxItems: number): Promise<QueuedItem[]> {
    return this.run(async () => (await this.read()).slice(0, Math.max(0, maxItems)));
  }

  /** Remove items by id — only ever called after the desktop's ack. */
  ack(ids: number[]): Promise<void> {
    return this.run(async () => {
      const remove = new Set(ids);
      const items = (await this.read()).filter((item) => !remove.has(item.id));
      await this.store.set(QUEUE_KEY, items);
    });
  }

  size(): Promise<number> {
    return this.run(async () => (await this.read()).length);
  }

  droppedTotal(): Promise<number> {
    return this.run(async () => (await this.store.get<number>(DROPPED_KEY)) ?? 0);
  }

  // --- internals ---

  private async read(): Promise<QueuedItem[]> {
    return (await this.store.get<QueuedItem[]>(QUEUE_KEY)) ?? [];
  }

  private async nextId(): Promise<number> {
    const id = ((await this.store.get<number>(SEQ_KEY)) ?? 0) + 1;
    await this.store.set(SEQ_KEY, id);
    return id;
  }

  private run<T>(op: () => Promise<T>): Promise<T> {
    const result = this.tail.then(op, op);
    // Keep the chain alive past a rejection so later ops still run in order.
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
