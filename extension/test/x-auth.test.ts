import { test, expect, describe } from 'bun:test';

import { xAuthHeaders } from '../lib/x-auth';

/* Read from X's bundle at runtime, never baked in — see `x-bearer`. The tests
   pass one in, which is the only place a literal belongs. */
const BEARER = 'Bearer read-from-the-page';

// Which posts want an Article body or a thread moved to the app with the
// parsers (ADR-0061, `apps/desktop/test/raw-capture.test.ts`); what stays here
// is how the fetch is signed.

describe('xAuthHeaders', () => {
  test('builds the two headers X requires from the page cookie', () => {
    expect(xAuthHeaders('foo=1; ct0=abc123; bar=2', BEARER)).toEqual({
      authorization: BEARER,
      'x-csrf-token': 'abc123',
    });
  });

  test('finds ct0 at the start of the cookie string', () => {
    expect(xAuthHeaders('ct0=xyz', BEARER)?.['x-csrf-token']).toBe('xyz');
  });

  test('is not fooled by a cookie whose name merely ends in ct0', () => {
    expect(xAuthHeaders('notct0=wrong; ct0=right', BEARER)?.['x-csrf-token']).toBe('right');
    expect(xAuthHeaders('notct0=wrong', BEARER)).toBeNull();
  });

  test('a signed-out reader has no ct0, so nothing is asked of X', () => {
    expect(xAuthHeaders('', BEARER)).toBeNull();
    expect(xAuthHeaders('auth_token=only', BEARER)).toBeNull();
  });

  test('carries no account credential — only the public client constant and the CSRF token', () => {
    const headers = xAuthHeaders('ct0=abc; auth_token=SECRET', BEARER);
    expect(JSON.stringify(headers)).not.toContain('SECRET');
    expect(Object.keys(headers ?? {}).sort()).toEqual(['authorization', 'x-csrf-token']);
  });
});
