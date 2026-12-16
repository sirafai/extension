import { describe, expect, test } from 'bun:test';

import { captureWanted, isSourceEnabled, setSourceEnabled } from '../lib/source-switch';
import type { QueueStore } from '../lib/offline-queue';

function memStore(): QueueStore {
  const map = new Map<string, unknown>();
  return { get: async <T>(k: string) => map.get(k) as T | undefined, set: async (k, v) => void map.set(k, v) };
}

describe('per-platform switches (popup v2 settings)', () => {
  test('X and Instagram are on until switched off', async () => {
    const store = memStore();
    expect(await isSourceEnabled(store, 'x')).toBe(true);
    await setSourceEnabled(store, 'x', false);
    expect(await isSourceEnabled(store, 'x')).toBe(false);
    expect(await captureWanted(store, 'x')).toBe(false);
    expect(await captureWanted(store, 'instagram')).toBe(true);
  });

  test('other platforms are governed by their own switches, not this one', async () => {
    const store = memStore();
    expect(await captureWanted(store, 'pinterest')).toBe(true);
    expect(await captureWanted(store, 'chrome')).toBe(true);
  });
});
