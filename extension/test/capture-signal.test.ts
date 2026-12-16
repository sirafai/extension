import { describe, expect, test } from 'bun:test';
import type { RawBookmark } from '@siraf/contracts';

import { captureLabel, delivered, failed, publicOf, saving } from '../lib/capture-signal';

const post: RawBookmark = { platform: 'x', sourceId: '1', author: { handle: 'jack' } } as RawBookmark;
const page: RawBookmark = { platform: 'chrome', sourceId: 'u', url: 'https://www.example.com/a' } as RawBookmark;

describe('capture signal (popup Saving → Saved)', () => {
  test('labels: a handle, else a title, else the site', () => {
    expect(captureLabel(post)).toBe('@jack');
    expect(captureLabel({ ...page, title: 'A page' })).toBe('A page');
    expect(captureLabel(page)).toBe('example.com');
  });

  test('saving, then saved when the desktop stores it', () => {
    const s = saving(post, 1);
    expect(s.state).toBe('saving');
    const next = delivered(s, [{ bookmark: post, status: 'stored' }], 2);
    expect(publicOf(next)).toEqual({ state: 'saved', at: 2, label: '@jack' });
  });

  test('a duplicate counts as saved (it is in the library)', () => {
    expect(delivered(saving(post, 1), [{ bookmark: post, status: 'duplicate' }], 2)?.state).toBe('saved');
  });

  test('an invalid answer is "not saved"', () => {
    expect(delivered(saving(post, 1), [{ bookmark: post, status: 'invalid' }], 2)?.state).toBe('failed');
  });

  test('a backlog item draining behind it does not move it', () => {
    const s = saving(post, 1);
    expect(delivered(s, [{ bookmark: page, status: 'stored' }], 2)).toBe(s);
  });

  test('a storage failure marks it failed', () => {
    expect(failed(saving(post, 1), 3)?.state).toBe('failed');
    expect(failed(null, 3)).toBeNull();
  });
});
