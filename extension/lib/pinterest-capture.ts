// What a click on "Save to Siraf" captures (ADR-0055). Pure: the content script
// hands in the page, the teed responses and the visible cards as plain data.
//
// RAW, NOT PARSED (ADR-0061): the page's own feed responses (rich: the original
// image, the mp4) and the cards drawn on screen (the safety net) go to the app
// as they are, with which page this is; the app reads the pins out of them and
// keeps only the page's own — on a pin page that pin, on a board its feed.

import type { RawCapture } from '@siraf/contracts';

import { rawCapture } from './raw-capture';
import { resourceBelongsTo, type DomCard, type PinterestPage } from './routes/pinterest';

/** The most responses held for one page; an endless feed must not grow the tab without bound. */
export const POOL_MAX = 60;

/**
 * The responses one page's own feeds have carried so far. Held in the tab's
 * memory only, dropped when the page changes; nothing leaves until a click.
 */
export class PinPool {
  private bodies: unknown[] = [];

  clear(): void {
    this.bodies = [];
  }

  /** Take a teed response if it is one of THIS page's feeds. Returns whether it was kept. */
  take(page: PinterestPage, resource: string, status: number, body: string): boolean {
    if (status < 200 || status >= 300 || !resourceBelongsTo(page, resource)) return false;
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      return false;
    }
    this.bodies.push(json);
    if (this.bodies.length > POOL_MAX) this.bodies.shift();
    return true;
  }

  values(): unknown[] {
    return [...this.bodies];
  }
}

/** The capture for a click: the page, its feeds, the cards it shows. Null on a
 *  page that is not a pin, a board or saved pins, or with nothing to send. */
export function pageCapture(
  page: PinterestPage,
  pool: PinPool,
  cards: DomCard[],
  heading: string | undefined,
  url: string,
): RawCapture | null {
  if (page.kind === 'other') return null;
  const responses = pool.values();
  if (responses.length === 0 && cards.length === 0) return null;
  return rawCapture('pinterest.page', { responses, cards }, { url, context: { page, ...(heading ? { heading } : {}) } });
}
