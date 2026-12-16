// RAW CAPTURES (ADR-0061, protocol v5): what the extension sends instead of
// parsed saves. The app parses them with its own (private) adapters.
//
// The helpers below look at a response only as JSON — "the object whose
// `rest_id` is this id", "the timeline's `tweet-<id>` entries" — never at what a
// post says. That is the line: knowing where a thing is, not reading it.

import type { RawBookmark, RawCapture, RawCaptureSource } from '@siraf/contracts';

/** Anything the extension queues or sends as one ingest item: a save it made
 *  itself (a Chrome bookmark, a page), or a raw capture for the app to parse. */
export type CaptureItem = RawBookmark | RawCapture;

export function rawCapture(
  source: RawCaptureSource,
  payload: unknown,
  extra: { op?: string; url?: string; context?: Record<string, unknown>; capturedAt?: number } = {},
): RawCapture {
  return {
    kind: 'raw',
    source,
    payload,
    ...(extra.op ? { op: extra.op } : {}),
    ...(extra.url ? { url: extra.url } : {}),
    ...(extra.context ? { context: extra.context } : {}),
    capturedAt: extra.capturedAt ?? Date.now(),
  };
}

export function isRaw(item: CaptureItem): item is RawCapture {
  return (item as { kind?: unknown }).kind === 'raw';
}

/** The platform an item is from (a raw capture's source names it). */
export function platformOf(item: CaptureItem): string {
  return isRaw(item) ? item.source.split('.')[0]! : item.platform;
}

export function parseJson(text: string | null | undefined): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The first object (depth-first) for which `match` holds, or null. Iterative:
 *  a response can be deep. */
export function findObject(body: unknown, match: (node: Record<string, unknown>) => boolean): Record<string, unknown> | null {
  const stack: unknown[] = [body];
  while (stack.length > 0) {
    const node = stack.pop();
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i -= 1) stack.push(node[i]);
    } else if (node !== null && typeof node === 'object') {
      const object = node as Record<string, unknown>;
      if (match(object)) return object;
      const values = Object.values(object);
      for (let i = values.length - 1; i >= 0; i -= 1) stack.push(values[i]);
    }
  }
  return null;
}

/** Every value of `key` found anywhere in `body` that is a string. */
export function stringsAt(body: unknown, key: string): string[] {
  const out: string[] = [];
  findObject(body, (node) => {
    const value = node[key];
    if (typeof value === 'string') out.push(value);
    return false;
  });
  return out;
}

/** The post ids of an X timeline page, in order: its `tweet-<id>` entries. This
 *  is how a scroll knows it found new saves, without reading them. */
export function timelineTweetIds(body: unknown): string[] {
  const ids: string[] = [];
  for (const entryId of stringsAt(body, 'entryId')) {
    const match = /^tweet-(\d+)$/.exec(entryId);
    if (match) ids.push(match[1]!);
  }
  return ids;
}

/** A post's node in an X response: the object whose `rest_id` is the id. */
export function tweetNode(body: unknown, id: string): Record<string, unknown> | null {
  return findObject(body, (node) => node['rest_id'] === id && ('legacy' in node || 'details' in node || 'core' in node));
}

/**
 * A short-lived LRU of the responses a page loaded, so a click finds the node
 * it refers to without fetching anything (ADR-0035 real-time capture). Holds
 * parsed JSON; bounded by count, so a long scroll cannot grow it without end.
 */
export class ResponseCache {
  private readonly bodies: unknown[] = [];

  constructor(private readonly max = 40) {}

  add(body: unknown): void {
    if (body === undefined) return;
    this.bodies.push(body);
    if (this.bodies.length > this.max) this.bodies.shift();
  }

  /** The newest cached object for which `match` holds. */
  find(match: (node: Record<string, unknown>) => boolean): Record<string, unknown> | null {
    for (let i = this.bodies.length - 1; i >= 0; i -= 1) {
      const hit = findObject(this.bodies[i], match);
      if (hit) return hit;
    }
    return null;
  }

  get size(): number {
    return this.bodies.length;
  }
}
