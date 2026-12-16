// Reading X's bearer from X's own bundle instead of baking one in.
//
// The constant this replaces had been truncated at the `=` — 60 characters of
// a 104-character token — so every request it signed came back 401, and the
// queue read that as a signed-out account and stopped for the session.
import { test, expect, describe, beforeEach } from 'bun:test';

import { readWebBearer, forgetWebBearer } from '../lib/x-bearer';

/* SHAPED LIKE X'S, BUT NOT X'S. The same leading run of A's, the same encoded
   `=` in the MIDDLE — which is the whole bug, since the old constant was cut
   there — and the same 104-character length. A real token does not belong in
   the repository, including in a test. */
const REAL =
  'AAAAAAAAAAAAAAAAAAAAAsyntheticFIXTUREnotArealTOKEN012345678%3D9abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN';

beforeEach(() => forgetWebBearer());

describe('readWebBearer', () => {
  test('finds the token in a bundle', async () => {
    const bearer = await readWebBearer(
      () => ['https://abs.twimg.com/a.js'],
      async () => `x=1;var t="${REAL}";`,
    );
    expect(bearer).toBe(`Bearer ${REAL.replace('%3D', '=')}`);
  });

  test('keeps everything after the = rather than stopping at it', async () => {
    // The whole bug: `=` is not the end of the token.
    const bearer = await readWebBearer(
      () => ['https://abs.twimg.com/a.js'],
      async () => REAL,
    );
    /* Decoded, so `%3D` (three characters) becomes `=` (one) — and crucially
       everything AFTER it survives, which is what the old constant lost. */
    expect(bearer!.length).toBe('Bearer '.length + REAL.length - 2);
    expect(bearer!.endsWith(REAL.slice(-8))).toBe(true);
    expect(bearer).toContain('=');
    expect(bearer).not.toContain('%3D');
  });

  test('tries the next bundle when one will not load', async () => {
    const bearer = await readWebBearer(
      () => ['https://abs.twimg.com/bad.js', 'https://abs.twimg.com/good.js'],
      async (url) => {
        if (url.includes('bad')) throw new Error('network');
        return REAL;
      },
    );
    expect(bearer).not.toBeNull();
  });

  test('returns null rather than guessing', async () => {
    // A wrong token spends the account's rate limit and reads as signed out.
    expect(
      await readWebBearer(
        () => ['https://abs.twimg.com/a.js'],
        async () => 'nothing that looks like a token',
      ),
    ).toBeNull();
  });

  test('reads the bundle once, however many callers ask', async () => {
    let reads = 0;
    const scripts = () => ['https://abs.twimg.com/a.js'];
    const fetchText = async (): Promise<string> => {
      reads += 1;
      return REAL;
    };
    await Promise.all([
      readWebBearer(scripts, fetchText),
      readWebBearer(scripts, fetchText),
    ]);
    await readWebBearer(scripts, fetchText);
    expect(reads).toBe(1);
  });
});
