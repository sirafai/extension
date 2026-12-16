import { test, expect, describe } from 'bun:test';
import { parseBatch } from '@siraf/contracts';
import type { RawBookmark } from '@siraf/contracts';

const good1: RawBookmark = { platform: 'x', sourceId: 'a-1' };
const bad = { platform: 'tiktok', sourceId: 'b-2' }; // unknown platform → reject
const good2: RawBookmark = {
  platform: 'chrome',
  sourceId: 'c-3',
  title: 'Hi',
  url: 'https://x.test',
};

describe('parseBatch', () => {
  test('collects valid items and records errors by index; one bad item never aborts the batch', () => {
    const result = parseBatch([good1, bad, good2]);

    expect(result.valid).toHaveLength(2);
    expect(result.valid).toEqual([good1, good2]);

    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.index).toBe(1);
    expect(result.errors[0]?.issues.some((i) => i.path[0] === 'platform')).toBe(true);
  });

  test('empty input yields empty results', () => {
    const result = parseBatch([]);
    expect(result.valid).toEqual([]);
    expect(result.errors).toEqual([]);
  });

  test('all-valid input yields no errors', () => {
    const result = parseBatch([good1, good2]);
    expect(result.valid).toHaveLength(2);
    expect(result.errors).toHaveLength(0);
  });
});
