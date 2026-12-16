import { beforeEach, describe, expect, test } from 'bun:test';

import { INSTALL_ID_KEY, clientName, installId, resetInstallIdCache } from '../lib/install-id';
import type { QueueStore } from '../lib/offline-queue';

function memStore(seed: Record<string, unknown> = {}): QueueStore & { map: Map<string, unknown> } {
  const map = new Map<string, unknown>(Object.entries(seed));
  return { map, get: async <T>(k: string) => map.get(k) as T | undefined, set: async (k, v) => void map.set(k, v) };
}

beforeEach(() => resetInstallIdCache());

describe('install id (connect consent)', () => {
  test('made once and kept', async () => {
    const store = memStore();
    const id = await installId(store, () => 'made-0000-1111');
    expect(id).toBe('made-0000-1111');
    expect(store.map.get(INSTALL_ID_KEY)).toBe('made-0000-1111');
  });

  test('an existing id is read, not remade', async () => {
    const store = memStore({ [INSTALL_ID_KEY]: 'kept-2222-3333' });
    expect(await installId(store, () => 'never')).toBe('kept-2222-3333');
  });

  test('concurrent first calls share one id', async () => {
    const store = memStore();
    let n = 0;
    const [a, b] = await Promise.all([installId(store, () => `id-${++n}-xxxxxx`), installId(store, () => `id-${++n}-xxxxxx`)]);
    expect(a).toBe(b);
  });

  test('client name from the browser brands', () => {
    expect(clientName([{ brand: 'Google Chrome' }])).toBe('Chrome');
    expect(clientName([{ brand: 'Microsoft Edge' }])).toBe('Edge');
    expect(clientName(undefined)).toBe('Chrome');
  });
});
