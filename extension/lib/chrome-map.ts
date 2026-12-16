// Chrome's own bookmark nodes → saves. Not one of the private platform parsers:
// a Chrome bookmark is already a URL, a title and a folder, and the extension
// reads it from Chrome itself (ADR-0037). Kept here so the extension needs no
// private package (ADR-0061).

// The concrete Chrome adapter: turn a `chrome.bookmarks` tree into `RawBookmark`s.
// Pure + browser-agnostic (no `node:*`, no DOM, no `chrome.*`) — it consumes a
// plain tree structure, so it's importable anywhere and unit-testable on its own.
//
// There is deliberately NO shared `SourceAdapter` interface (ADR-0037 / ADR-0029,
// rule-of-three): the X and Chrome adapters share only their OUTPUT `RawBookmark`.
// The X adapter parses an intercepted GraphQL response; this one walks a local
// tree — disjoint inputs, so only the `src/<platform>/` directory convention is
// shared.

import type { RawBookmark } from '@siraf/contracts';

/**
 * The subset of `chrome.bookmarks.BookmarkTreeNode` the mapper reads. Structurally
 * a supertype of the real node, so `chrome.bookmarks.getTree()` output passes
 * straight in without a cast.
 */
export interface BookmarkNode {
  id: string;
  parentId?: string;
  title?: string;
  /** Present on a bookmark leaf; absent on a folder. */
  url?: string;
  /** ms since epoch — when the user bookmarked it. */
  dateAdded?: number;
  children?: BookmarkNode[];
}

/** Chrome's root node id; its direct children are the structural containers. */
const ROOT_ID = '0';

function nonEmpty(value: string | undefined): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * A folder the *user* created — not the root and not a top-level structural
 * container (Bookmarks Bar / Other / Mobile / Managed). Containers are the direct
 * children of the root, so they carry `parentId === '0'`; user folders never do.
 * Detected structurally (by the stable root id), never by the localized title.
 */
function isUserFolder(node: BookmarkNode | undefined): boolean {
  return (
    node !== undefined && node.id !== ROOT_ID && node.parentId !== undefined && node.parentId !== ROOT_ID
  );
}

// The largest absolute ms a JS `Date` accepts; beyond it `toISOString()` throws
// `RangeError`. Chrome never produces such a `dateAdded`, but the adapter is total
// (a malformed node must never abort a whole Batch Import), so we guard it.
const MAX_TIME_MS = 8.64e15;

/** ms-epoch → UTC ISO-8601 (an exact `savedAt`, unlike X's approximate order). */
function toIso(ms: number | undefined): string | undefined {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || Math.abs(ms) > MAX_TIME_MS) return undefined;
  return new Date(ms).toISOString();
}

/**
 * Map a single bookmark node (given its parent, for folder/container logic) to a
 * `RawBookmark`, or `null` when the node isn't a mappable leaf (a folder — no
 * `url`). `sourceId` is the URL verbatim (ADR-0037): for Chrome the URL *is* the
 * identity, so `sourceId === url`. Used by both Batch Import (`mapChromeTree`) and
 * Real-time Capture (one `onCreated` node + its fetched parent).
 */
export function mapChromeNode(node: BookmarkNode, parent: BookmarkNode | undefined): RawBookmark | null {
  const url = nonEmpty(node.url);
  if (!url) return null;

  const bookmark: RawBookmark = { platform: 'chrome', sourceId: url, url };
  const title = nonEmpty(node.title);
  if (title) bookmark.title = title; // empty title omitted → desktop derives one later
  const savedAt = toIso(node.dateAdded);
  if (savedAt) bookmark.savedAt = savedAt;
  if (isUserFolder(parent)) {
    const folder = nonEmpty(parent?.title);
    if (folder) bookmark.folder = folder;
  }
  return bookmark;
}

/**
 * Walk a `chrome.bookmarks.getTree()` result (an array whose sole element is the
 * root) and emit one `RawBookmark` per leaf, in tree order. Folders are never
 * items; each leaf carries its immediate *user* folder (containers stripped).
 * Schemes are NOT filtered here — the extension forwards every leaf verbatim; the
 * desktop keeps only http/https at insert (ADR-0037).
 */
export function mapChromeTree(tree: BookmarkNode[]): RawBookmark[] {
  const out: RawBookmark[] = [];
  const visit = (node: BookmarkNode, parent: BookmarkNode | undefined): void => {
    if (nonEmpty(node.url)) {
      const bookmark = mapChromeNode(node, parent);
      if (bookmark) out.push(bookmark);
      return; // a leaf has no children
    }
    for (const child of node.children ?? []) visit(child, node);
  };
  for (const root of tree) visit(root, undefined);
  return out;
}
