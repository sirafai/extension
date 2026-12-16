// The install id behind the connect consent (ADR-0060): made once, the first time
// it is asked for, and kept in `chrome.storage.local` for the life of the install.
// Removing the extension removes it, so a reinstall is a new install and Siraf
// asks again — which is the point.

import type { QueueStore } from './offline-queue';
import type { Identity } from './native-messages';

export const INSTALL_ID_KEY = 'siraf:installId';

/** The browser's own name, as well as the extension can tell. */
export function clientName(brands: readonly { brand: string }[] | undefined): string {
  const names = (brands ?? []).map((b) => b.brand);
  if (names.some((n) => n.includes('Edge'))) return 'Edge';
  if (names.some((n) => n.includes('Brave'))) return 'Brave';
  if (names.some((n) => n.includes('Opera'))) return 'Opera';
  return 'Chrome';
}

let pending: Promise<string> | null = null;

/** Read the id, or make and keep one. Concurrent first calls share one answer. */
export function installId(store: QueueStore, make: () => string = () => crypto.randomUUID()): Promise<string> {
  pending ??= (async () => {
    const known = await store.get<string>(INSTALL_ID_KEY);
    if (typeof known === 'string' && known.length >= 8) return known;
    const made = make();
    await store.set(INSTALL_ID_KEY, made);
    return made;
  })().catch((error: unknown) => {
    pending = null; // a storage failure must not stick for the worker's life
    throw error;
  });
  return pending;
}

/** For tests: forget the cached answer. */
export function resetInstallIdCache(): void {
  pending = null;
}

export async function identity(
  store: QueueStore,
  brands?: readonly { brand: string }[],
): Promise<Identity> {
  return { installId: await installId(store), client: clientName(brands) };
}
