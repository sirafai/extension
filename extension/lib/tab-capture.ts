// The Chrome half of popup v2's captures: read a page, let the reader drag a
// rectangle on it, take what shows, or scroll and stitch the whole page. Every
// decision is in `lib/screen-capture.ts`; this only drives the tab.
//
// The functions handed to `chrome.scripting.executeScript` run IN the page, so
// they are self-contained: nothing from this module's scope reaches them.

import { MAX_PAGE_PIXELS, cropBox, dataUrlBytes, tilePlan, type PageInfo, type Rect } from './screen-capture';

/** Read what the page says about itself. Runs in the page. */
function readPageInPage(): Omit<PageInfo, 'url'> {
  const meta = (name: string): string | undefined =>
    document.querySelector(`meta[name="${name}"], meta[property="${name}"]`)?.getAttribute('content')?.trim() || undefined;
  const main = document.querySelector('article') ?? document.querySelector('main') ?? document.body;
  const text = ((main as HTMLElement | null)?.innerText ?? '').replace(/\n{3,}/g, '\n\n').trim().slice(0, 20_000);
  return {
    title: meta('og:title') ?? document.title,
    description: meta('description') ?? meta('og:description'),
    author: meta('author') ?? meta('article:author'),
    text,
  };
}

/** Let the reader drag a rectangle; resolve with it (CSS px) or null for Esc
 *  or a click. The overlay is gone, two frames painted, before it resolves, so
 *  the screenshot after it does not contain it. Runs in the page. */
function pickRegionInPage(hint: string): Promise<(Rect & { viewportWidth: number }) | null> {
  return new Promise((resolve) => {
    const root = document.createElement('div');
    root.style.cssText =
      'position:fixed;inset:0;z-index:2147483647;cursor:crosshair;background:rgba(0,0,0,.28);user-select:none;';
    const box = document.createElement('div');
    box.style.cssText =
      'position:fixed;display:none;border:1.5px solid #fff;border-radius:2px;box-shadow:0 0 0 100vmax rgba(0,0,0,.35);pointer-events:none;';
    const tip = document.createElement('div');
    tip.textContent = hint;
    tip.style.cssText =
      'position:fixed;top:16px;left:50%;transform:translateX(-50%);background:#15181c;color:#fff;padding:8px 14px;border-radius:9999px;font:500 13px/1.3 system-ui,-apple-system,Vazirmatn,sans-serif;pointer-events:none;';
    root.append(box, tip);
    document.documentElement.append(root);
    let start: { x: number; y: number } | null = null;
    let rect: Rect = { x: 0, y: 0, width: 0, height: 0 };
    const finish = (value: (Rect & { viewportWidth: number }) | null): void => {
      window.removeEventListener('keydown', onKey, true);
      root.remove();
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(value)));
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        finish(null);
      }
    };
    window.addEventListener('keydown', onKey, true);
    root.addEventListener('pointerdown', (event) => {
      start = { x: event.clientX, y: event.clientY };
      root.setPointerCapture(event.pointerId);
      root.style.background = 'transparent';
      tip.style.display = 'none';
      box.style.display = 'block';
    });
    root.addEventListener('pointermove', (event) => {
      if (!start) return;
      rect = {
        x: Math.min(start.x, event.clientX),
        y: Math.min(start.y, event.clientY),
        width: Math.abs(event.clientX - start.x),
        height: Math.abs(event.clientY - start.y),
      };
      Object.assign(box.style, { left: `${rect.x}px`, top: `${rect.y}px`, width: `${rect.width}px`, height: `${rect.height}px` });
    });
    root.addEventListener('pointerup', () => {
      finish(rect.width >= 4 && rect.height >= 4 ? { ...rect, viewportWidth: window.innerWidth } : null);
    });
  });
}

/** A one-line note drawn over the page. Runs in the page. */
function toastInPage(text: string, rtl: boolean): void {
  const el = document.createElement('div');
  el.dir = rtl ? 'rtl' : 'ltr';
  el.textContent = text;
  el.setAttribute('role', 'status');
  el.style.cssText =
    'position:fixed;bottom:24px;left:50%;transform:translateX(-50%);z-index:2147483647;background:#15181c;color:#fff;padding:10px 16px;border-radius:9999px;font:500 13px/1.3 system-ui,-apple-system,Vazirmatn,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.35);pointer-events:none;';
  document.documentElement.append(el);
  setTimeout(() => el.remove(), 2600);
}

function geometryInPage(): { height: number; viewportHeight: number; viewportWidth: number; scrollY: number } {
  return {
    height: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0),
    viewportHeight: window.innerHeight,
    viewportWidth: window.innerWidth,
    scrollY: window.scrollY,
  };
}

function scrollInPage(y: number): number {
  window.scrollTo({ top: y, left: 0, behavior: 'instant' as ScrollBehavior });
  return window.scrollY;
}

/** Hide what is pinned to the screen (headers, cookie bars) so it is not drawn
 *  once per tile; `false` puts it back. Runs in the page. */
function pinnedInPage(hide: boolean): void {
  const key = '__sirafHiddenPinned';
  const holder = window as unknown as Record<string, HTMLElement[] | undefined>;
  if (hide) {
    const hidden: HTMLElement[] = [];
    for (const node of Array.from(document.querySelectorAll<HTMLElement>('body *'))) {
      const position = getComputedStyle(node).position;
      if ((position === 'fixed' || position === 'sticky') && node.style.visibility !== 'hidden') {
        node.style.visibility = 'hidden';
        hidden.push(node);
      }
    }
    holder[key] = hidden;
  } else {
    for (const node of holder[key] ?? []) node.style.visibility = '';
    holder[key] = undefined;
  }
}

async function run<A extends unknown[], R>(tabId: number, func: (...args: A) => R, args: A): Promise<Awaited<R>> {
  const [result] = await chrome.scripting.executeScript({ target: { tabId }, func, args });
  return result?.result as Awaited<R>;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/* Chrome allows about two screenshots a second per extension, across all of
   them: every capture goes through here, spaced out, and one refusal for the
   quota is waited out and tried once more. */
const SHOT_GAP_MS = 600;
let lastShot = 0;
async function shoot(windowId: number): Promise<string> {
  const wait = lastShot + SHOT_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastShot = Date.now();
  try {
    return await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
  } catch (error) {
    if (!String(error).includes('MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND')) throw error;
    await sleep(1_100);
    lastShot = Date.now();
    return chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
  }
}

export async function readPage(tabId: number): Promise<Omit<PageInfo, 'url'> | null> {
  try {
    return await run(tabId, readPageInPage, []);
  } catch {
    return null; // a page Chrome does not let extensions read (chrome://, the Web Store)
  }
}

export async function toast(tabId: number, text: string, rtl: boolean): Promise<void> {
  await run(tabId, toastInPage, [text, rtl]).catch(() => undefined);
}

async function encode(canvas: OffscreenCanvas, jpeg: boolean): Promise<Uint8Array> {
  const blob = await canvas.convertToBlob(jpeg ? { type: 'image/jpeg', quality: 0.9 } : { type: 'image/png' });
  return new Uint8Array(await blob.arrayBuffer());
}

async function bitmapOf(dataUrl: string): Promise<ImageBitmap> {
  return createImageBitmap(new Blob([dataUrlBytes(dataUrl).buffer as ArrayBuffer], { type: 'image/png' }));
}

/** What shows in the tab, as PNG bytes. */
export async function captureVisible(windowId: number): Promise<Uint8Array> {
  return dataUrlBytes(await shoot(windowId));
}

/** Let the reader drag a rectangle, then take just that. Null when they
 *  pressed Esc or only clicked. */
export async function captureRegion(tabId: number, windowId: number, hint: string): Promise<Uint8Array | null> {
  const rect = await run(tabId, pickRegionInPage, [hint]);
  if (!rect) return null;
  const shot = await bitmapOf(await shoot(windowId));
  const box = cropBox(rect, rect.viewportWidth, shot.width, shot.height);
  if (!box) return null;
  const canvas = new OffscreenCanvas(box.sw, box.sh);
  canvas.getContext('2d')!.drawImage(shot, box.sx, box.sy, box.sw, box.sh, 0, 0, box.sw, box.sh);
  return encode(canvas, false);
}

/** Scroll the page a viewport at a time and stitch the shots. Pinned bars are
 *  hidden after the first tile and everything is put back, scroll included.
 *  Chrome allows about two captures a second, hence the pause. */
export async function captureFullPage(tabId: number, windowId: number): Promise<{ bytes: Uint8Array; ext: 'png' | 'jpg' }> {
  const geometry = await run(tabId, geometryInPage, []);
  let canvas: OffscreenCanvas | null = null;
  let context: OffscreenCanvasRenderingContext2D | null = null;
  try {
    // The first tile also sets the scale (device pixels per CSS pixel) and
    // with it how many tiles fit under the canvas ceiling.
    let plan = { positions: [0], height: geometry.viewportHeight };
    let scale = 1;
    for (let i = 0; i < plan.positions.length; i += 1) {
      const actual = await run(tabId, scrollInPage, [plan.positions[i]!]);
      if (i === 1) await run(tabId, pinnedInPage, [true]);
      await sleep(250);
      const tile = await bitmapOf(await shoot(windowId));
      if (i === 0) {
        scale = tile.width / Math.max(1, geometry.viewportWidth);
        const maxTiles = Math.max(1, Math.floor(MAX_PAGE_PIXELS / Math.max(1, geometry.viewportHeight * scale)));
        plan = tilePlan(geometry.height, geometry.viewportHeight, maxTiles);
        canvas = new OffscreenCanvas(tile.width, Math.round(plan.height * scale));
        context = canvas.getContext('2d')!;
      }
      context!.drawImage(tile, 0, Math.round(actual * scale));
    }
  } finally {
    await run(tabId, pinnedInPage, [false]).catch(() => undefined);
    await run(tabId, scrollInPage, [geometry.scrollY]).catch(() => undefined);
  }
  const jpeg = canvas!.height > 4_000;
  return { bytes: await encode(canvas!, jpeg), ext: jpeg ? 'jpg' : 'png' };
}
