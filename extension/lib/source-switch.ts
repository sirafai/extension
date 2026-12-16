// Popup v2's per-platform switches for the sources that are ON by default: X
// and Instagram (in a build that has it). Off means a capture from that site is
// dropped in the service worker before it is queued; the explicit imports
// ("Last 25", "Import All") still work, since pressing one is its own yes.
// Pinterest and Chrome's real-time capture keep their own default-off switches
// (`pinterest-switch`, `chrome-realtime`). Chrome-free: the store is injected.

import type { QueueStore } from './offline-queue';

export type SwitchedSource = 'x' | 'instagram';

export const sourceKey = (platform: SwitchedSource): string => `siraf:source:${platform}`;

/** Absent → on: these sources worked before the switch existed. */
export async function isSourceEnabled(store: QueueStore, platform: SwitchedSource): Promise<boolean> {
  return (await store.get<boolean>(sourceKey(platform))) !== false;
}

export async function setSourceEnabled(store: QueueStore, platform: SwitchedSource, on: boolean): Promise<void> {
  await store.set(sourceKey(platform), on);
}

/** Whether a real-time capture from `platform` is still wanted. */
export async function captureWanted(store: QueueStore, platform: string): Promise<boolean> {
  return platform === 'x' || platform === 'instagram' ? isSourceEnabled(store, platform) : true;
}
