// The one `chrome.storage.local`-backed KV, behind the swappable `QueueStore`
// interface (ADR: IndexedDB is the documented escape hatch). Shared by the
// background SW (Offline Queue + the Real-time opt-in flag) and the popup (reading
// / writing that flag), so both read the same store.

import type { QueueStore } from './offline-queue';

export const chromeStore: QueueStore = {
  async get<T>(key: string): Promise<T | undefined> {
    const record = await chrome.storage.local.get(key);
    return record[key] as T | undefined;
  },
  async set(key: string, value: unknown): Promise<void> {
    await chrome.storage.local.set({ [key]: value });
  },
};
