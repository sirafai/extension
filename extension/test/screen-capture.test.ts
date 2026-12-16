import { describe, expect, test } from 'bun:test';

import { bytesToBase64, captureName, cropBox, dataUrlBytes, pageBookmark, stamp, tilePlan } from '../lib/screen-capture';

describe('popup v2 captures', () => {
  test('a dragged rectangle maps to device pixels, clamped to the shot', () => {
    expect(cropBox({ x: 10, y: 20, width: 100, height: 50 }, 1000, 2000, 1200)).toEqual({ sx: 20, sy: 40, sw: 200, sh: 100 });
    expect(cropBox({ x: 950, y: 0, width: 200, height: 10 }, 1000, 2000, 1200)).toEqual({ sx: 1900, sy: 0, sw: 100, sh: 20 });
    expect(cropBox({ x: 0, y: 0, width: 0.4, height: 10 }, 1000, 1000, 800)).toBeNull();
  });

  test('a whole page scrolls one viewport at a time, the last flush with the bottom', () => {
    expect(tilePlan(2500, 1000, 12)).toEqual({ positions: [0, 1000, 1500], height: 2500 });
    expect(tilePlan(800, 1000, 12)).toEqual({ positions: [0], height: 1000 });
  });

  test('a very long page stops at the tile cap', () => {
    const plan = tilePlan(100_000, 1000, 3);
    expect(plan.positions).toEqual([0, 1000, 2000]);
    expect(plan.height).toBe(3000);
  });

  test('file names: title, what, when — nothing a file system refuses', () => {
    const d = new Date(2026, 11, 16, 16, 30, 5);
    expect(stamp(d)).toBe('2026-12-16 16.30.05');
    expect(captureName('region', 'A/B: "c"', d, 'png')).toBe('A B c — Region 2026-12-16 16.30.05.png');
    expect(captureName('page', undefined, d, 'jpg')).toBe('Full page 2026-12-16 16.30.05.jpg');
  });

  test('base64 round trip through a data URL', () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 255]);
    expect(dataUrlBytes(`data:image/png;base64,${bytesToBase64(bytes)}`)).toEqual(bytes);
  });

  test('a page save keeps its words; a bookmark keeps only the link', () => {
    const page = { url: 'https://example.com/a#top', title: ' A ', description: 'Desc', text: 'Body', author: 'Jane Doe' };
    expect(pageBookmark(page, 'page')).toEqual({
      platform: 'chrome', sourceId: 'https://example.com/a', url: 'https://example.com/a', title: 'A', text: 'Desc\n\nBody', pageAuthor: 'Jane Doe',
    });
    expect(pageBookmark(page, 'link')).toEqual({ platform: 'chrome', sourceId: 'https://example.com/a', url: 'https://example.com/a', title: 'A' });
  });

  test('not a web page, not a save', () => {
    expect(pageBookmark({ url: 'chrome://extensions' }, 'link')).toBeNull();
    expect(pageBookmark({ url: 'nonsense' }, 'page')).toBeNull();
  });
});
