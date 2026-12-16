// Popup v2's captures, as decisions rather than as Chrome calls: which part of a
// screenshot a dragged rectangle is, where to scroll for a whole page, what the
// file is called, what a page save carries. Pure, so each is tested; the service
// worker does the capturing (`lib/tab-capture.ts`).

import type { RawBookmark } from '@siraf/contracts';

/** The largest file the popup hands Siraf (the app refuses more). */
export const FILE_MAX_BYTES = 32 * 1024 * 1024;

/** A whole-page capture stops at this many device pixels tall: a canvas has a
 *  ceiling, and a page longer than this is rarely what anyone wants as one picture. */
export const MAX_PAGE_PIXELS = 16_000;

/** A rectangle in the page's CSS pixels, relative to the viewport. */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The part of a screenshot `img` (device pixels) that a CSS-pixel rectangle on a
 *  `viewportWidth`-wide page covers. Clamped to the image; null when nothing is left. */
export function cropBox(
  rect: Rect,
  viewportWidth: number,
  imgWidth: number,
  imgHeight: number,
): { sx: number; sy: number; sw: number; sh: number } | null {
  const scale = viewportWidth > 0 ? imgWidth / viewportWidth : 1;
  const sx = Math.max(0, Math.round(rect.x * scale));
  const sy = Math.max(0, Math.round(rect.y * scale));
  const ex = Math.min(imgWidth, Math.round((rect.x + rect.width) * scale));
  const ey = Math.min(imgHeight, Math.round((rect.y + rect.height) * scale));
  const sw = ex - sx;
  const sh = ey - sy;
  return sw >= 2 && sh >= 2 ? { sx, sy, sw, sh } : null;
}

/** Where to scroll for a whole-page capture: one viewport after another, the
 *  last one flush with the bottom, at most `maxTiles`. `height` is how much of
 *  the page (CSS px) the stitched picture covers. */
export function tilePlan(
  pageHeight: number,
  viewportHeight: number,
  maxTiles: number,
): { positions: number[]; height: number } {
  const vh = Math.max(1, viewportHeight);
  const total = Math.max(vh, pageHeight);
  const positions: number[] = [];
  for (let y = 0; y < total - vh && positions.length < maxTiles; y += vh) positions.push(y);
  if (positions.length < maxTiles) positions.push(total - vh);
  const last = positions[positions.length - 1] ?? 0;
  return { positions: [...new Set(positions)], height: Math.min(total, last + vh) };
}

const pad = (n: number): string => String(n).padStart(2, '0');

/** `2026-12-16 16.30.05` — sorts, and is legal in a file name on every OS. */
export function stamp(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())}.${pad(d.getSeconds())}`;
}

/** A capture's file name: the page's title, what was taken, when. */
export function captureName(kind: 'region' | 'visible' | 'page', title: string | undefined, d: Date, ext: 'png' | 'jpg'): string {
  const clean = (title ?? '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  const what = kind === 'region' ? 'Region' : kind === 'visible' ? 'Screen' : 'Full page';
  return `${clean ? `${clean} — ` : ''}${what} ${stamp(d)}.${ext}`;
}

/** Base64 of bytes, in chunks (a spread of a large array overflows the stack). */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/** The bytes inside a `data:` URL (what `captureVisibleTab` returns). */
export function dataUrlBytes(dataUrl: string): Uint8Array {
  const comma = dataUrl.indexOf(',');
  const binary = atob(dataUrl.slice(comma + 1));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

/** What a page tells about itself (read in the tab). */
export interface PageInfo {
  url: string;
  title?: string;
  description?: string;
  author?: string;
  text?: string;
}

/** A page save. `page` keeps what the page says about itself — its description,
 *  its readable text, its author — so it is found by its words; `link` is the
 *  address and the title only. Chrome's platform, the URL as identity
 *  (ADR-0037), so saving a page twice is one save. Null for what is not a web
 *  page (chrome://, a file, the Web Store's own pages). */
export function pageBookmark(page: PageInfo, mode: 'page' | 'link'): RawBookmark | null {
  let url: string;
  try {
    const parsed = new URL(page.url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    parsed.hash = '';
    url = parsed.toString();
  } catch {
    return null;
  }
  const title = page.title?.trim() || undefined;
  if (mode === 'link') return { platform: 'chrome', sourceId: url, url, ...(title ? { title } : {}) };
  const text = [page.description?.trim(), page.text?.trim()].filter(Boolean).join('\n\n').slice(0, 20_000) || undefined;
  // Cleaned by the app on the way in (ADR-0061); here only trimmed and bounded.
  const author = page.author?.replace(/\s+/g, ' ').trim().slice(0, 200) || undefined;
  return {
    platform: 'chrome',
    sourceId: url,
    url,
    ...(title ? { title } : {}),
    ...(text ? { text } : {}),
    ...(author ? { pageAuthor: author } : {}),
  };
}
