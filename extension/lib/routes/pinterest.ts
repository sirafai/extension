// Pinterest: which page the owner is on, and which of the page's own data
// responses are that page (ADR-0055).
//
// ROUTING, NOT PARSING (ADR-0061). The extension is open source; turning pins
// into saves is the app's, and stays private. What lives here is only what the
// page script must know to draw its button and keep the right responses. A
// copy of the same facts lives in the app's adapters; when Pinterest changes a
// path, both move.

export type PinterestPage =
  | { kind: 'pin'; pinId: string }
  | { kind: 'board'; user: string; board: string }
  | { kind: 'saved'; user: string }
  | { kind: 'other' };

/** A card the page shows, read as plain data. */
export interface DomCard {
  href: string;
  /** `img.srcset`, verbatim. */
  srcset?: string | undefined;
  /** `img.currentSrc || img.src`. */
  src?: string | undefined;
  /** `img.alt` — Pinterest's alt text is the pin's description. */
  alt?: string | undefined;
}

const isPinId = (value: string): boolean => /^\d{1,24}$/.test(value);

/** Paths that look like `/<user>/<board>/` but are Pinterest's own sections. */
const RESERVED = new Set([
  'pin', 'search', 'ideas', 'today', 'business', 'settings', 'news_hub', 'topics',
  'explore', 'video', 'shop', 'following', 'login', 'logout', 'about', 'resource',
]);

export function classifyPath(pathname: string): PinterestPage {
  const parts = pathname.split('/').filter(Boolean);
  const [first, second] = parts;
  if (first === 'pin' && second !== undefined && isPinId(second.split('--').pop() ?? '')) {
    return { kind: 'pin', pinId: second.split('--').pop() as string };
  }
  if (first === undefined || second === undefined) return { kind: 'other' };
  if (RESERVED.has(first)) return { kind: 'other' };
  if (second === '_saved') return { kind: 'saved', user: first };
  if (second.startsWith('_')) return { kind: 'other' };
  if (parts.length === 2) return { kind: 'board', user: first, board: second };
  return { kind: 'other' };
}

/** Whether a data response (`/resource/<name>/get/`) is the page's own feed. */
export function resourceBelongsTo(page: PinterestPage, resource: string): boolean {
  switch (page.kind) {
    case 'pin':
      return resource === 'PinResource';
    case 'board':
      return resource === 'BoardFeedResource' || resource === 'BoardSectionPinsResource';
    case 'saved':
      return resource === 'UserPinsResource' || resource === 'UserActivityPinsResource';
    default:
      return false;
  }
}
