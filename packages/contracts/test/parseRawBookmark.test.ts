import { test, expect, describe } from 'bun:test';
import { parseRawBookmark } from '@siraf/contracts';
import type { RawBookmark } from '@siraf/contracts';

// A rich X post: author + media + both timestamps. The fullest shape v1 carries.
const richX: RawBookmark = {
  platform: 'x',
  sourceId: '1786543210987654321',
  url: 'https://x.com/jane/status/1786543210987654321',
  text: 'shipping the wire contract today',
  author: {
    handle: 'jane',
    displayName: 'Jane Q.',
    avatarUrl: 'https://pbs.twimg.com/profile_images/jane.jpg',
  },
  media: [
    {
      url: 'https://pbs.twimg.com/media/abc.jpg',
      type: 'image',
      width: 1200,
      height: 800,
      altText: 'a diagram of the pipeline',
      posterUrl: 'https://pbs.twimg.com/media/abc-poster.jpg',
    },
  ],
  createdAt: '2026-06-25T10:15:30.000Z',
  savedAt: '2026-06-26T08:00:00.000Z',
};

// A sparse Chrome bookmark: just the four fields the browser can give us.
const sparseChrome: RawBookmark = {
  platform: 'chrome',
  sourceId: 'chrome-bookmark-9f2c',
  title: 'Siraf — visual bookmark manager',
  url: 'https://getsiraf.com',
};

describe('parseRawBookmark', () => {
  test('parses a valid rich X bookmark and preserves the value', () => {
    const result = parseRawBookmark(richX);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(result.value).toEqual(richX);
  });

  test('parses a valid sparse Chrome bookmark', () => {
    const result = parseRawBookmark(sparseChrome);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(result.value).toEqual(sparseChrome);
  });

  test('preserves a Chrome bookmark folder tag (ADR-0037)', () => {
    const withFolder: RawBookmark = { ...sparseChrome, folder: 'Design' };
    const result = parseRawBookmark(withFolder);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.folder).toBe('Design');
    expect(result.value).toEqual(withFolder);
  });

  test('rejects a bookmark missing platform, with an issue on platform', () => {
    const { platform, ...noPlatform } = richX;
    void platform;
    const result = parseRawBookmark(noPlatform);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected not ok');
    expect(result.issues.some((i) => i.path[0] === 'platform')).toBe(true);
  });

  test('rejects a bookmark missing sourceId, with an issue on sourceId', () => {
    const { sourceId, ...noSourceId } = sparseChrome;
    void sourceId;
    const result = parseRawBookmark(noSourceId);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected not ok');
    expect(result.issues.some((i) => i.path[0] === 'sourceId')).toBe(true);
  });

  test('strips an unknown extra field (lenient forward-compat)', () => {
    const withExtra = { ...sparseChrome, futureField: 'from a newer extension' };
    const result = parseRawBookmark(withExtra);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect('futureField' in result.value).toBe(false);
    expect(result.value).toEqual(sparseChrome);
  });

  test('hard-rejects an unknown platform value (not stripped)', () => {
    const tiktok = { ...sparseChrome, platform: 'tiktok' };
    const result = parseRawBookmark(tiktok);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected not ok');
    expect(result.issues.some((i) => i.path[0] === 'platform')).toBe(true);
  });

  test('accepts the instagram platform (ADR-0054)', () => {
    const result = parseRawBookmark({ platform: 'instagram', sourceId: '1000000000000000001' });
    expect(result.ok).toBe(true);
  });

  test('rejects a bad media type', () => {
    const badMedia = {
      ...sparseChrome,
      media: [{ url: 'https://example.com/clip.mp3', type: 'audio' }],
    };
    const result = parseRawBookmark(badMedia);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected not ok');
    expect(
      result.issues.some((i) => i.path[0] === 'media' && i.path.includes('type')),
    ).toBe(true);
  });

  test('never throws on hostile input', () => {
    expect(() => parseRawBookmark(null)).not.toThrow();
    expect(() => parseRawBookmark(42)).not.toThrow();
    expect(parseRawBookmark(undefined).ok).toBe(false);
  });

  // Quote-tweet capture (PRD #52 user story 8; ADR-0019 quote-as-relationship,
  // edge deferred to S14). The quoted POST rides along in the bookmark so context
  // isn't lost — it must SURVIVE the contract, not be stripped like an unknown.
  test('preserves a nested quoted post (not stripped)', () => {
    const withQuote: RawBookmark = {
      ...richX,
      quoted: {
        sourceId: '1700000000000000000',
        url: 'https://x.com/orig/status/1700000000000000000',
        text: 'the post being quoted',
        author: { handle: 'orig', displayName: 'Original Poster' },
        createdAt: '2026-06-20T00:00:00.000Z',
      },
    };
    const result = parseRawBookmark(withQuote);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.quoted?.sourceId).toBe('1700000000000000000');
    expect(result.value).toEqual(withQuote);
  });

  test('rejects a quoted post missing its sourceId', () => {
    const badQuote = { ...richX, quoted: { text: 'no id' } };
    const result = parseRawBookmark(badQuote);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected not ok');
    expect(
      result.issues.some((i) => i.path[0] === 'quoted' && i.path.includes('sourceId')),
    ).toBe(true);
  });
});

// --- ADR-0053: Article + expanded links on the wire ---

// An X Article save: the stub always rides along in the traffic; the body is
// filled in later by the extension's batched fetch.
const articleX: RawBookmark = {
  platform: 'x',
  sourceId: '2070603243797844338',
  url: 'https://x.com/0xSero/status/2070603243797844338',
  text: 'https://t.co/mCKYSBtzne',
  author: { handle: '0xSero', displayName: '0xSero' },
  links: [
    {
      url: 'https://t.co/mCKYSBtzne',
      expandedUrl: 'http://x.com/i/article/2070592846554361856',
      displayUrl: 'x.com/i/article/2070…',
    },
  ],
  article: {
    articleId: '2070592846554361856',
    title: "It's NOW or NEVER",
    previewText: 'Whether you want to believe it or not, the powers that be are reacting',
    coverMedia: {
      url: 'https://pbs.twimg.com/media/HLxAT1LW8AAOYKc.jpg',
      type: 'image',
      width: 1600,
      height: 900,
    },
  },
};

describe('RawBookmark: Article (ADR-0053)', () => {
  test('preserves an article stub', () => {
    const result = parseRawBookmark(articleX);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.article?.title).toBe("It's NOW or NEVER");
    expect(result.value.article?.articleId).toBe('2070592846554361856');
    expect(result.value.article?.coverMedia?.url).toContain('pbs.twimg.com');
  });

  test('preserves a fetched article body in both formats', () => {
    const withBody: RawBookmark = {
      ...articleX,
      article: {
        ...articleX.article!,
        plainText: 'Whether you want to believe it or not, the powers that be…',
        richContentState: { blocks: [{ type: 'header-one', text: 'Exhibit A:' }] },
      },
    };
    const result = parseRawBookmark(withBody);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.article?.plainText).toContain('powers that be');
    expect(result.value.article?.richContentState).toBeDefined();
  });

  test('an article stub without a body still parses (the body arrives later)', () => {
    const result = parseRawBookmark(articleX);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.article?.plainText).toBeUndefined();
  });

  test('rejects an article missing its articleId', () => {
    const bad = { ...articleX, article: { title: 'no id' } };
    const result = parseRawBookmark(bad);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(
      result.issues.some((i) => i.path[0] === 'article' && i.path.includes('articleId')),
    ).toBe(true);
  });
});

describe('RawBookmark: expanded links (ADR-0053)', () => {
  test('preserves expanded t.co targets', () => {
    const result = parseRawBookmark(articleX);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.links?.[0]?.expandedUrl).toBe(
      'http://x.com/i/article/2070592846554361856',
    );
  });

  test('a link entry requires both the shortener and its target', () => {
    const bad = { ...articleX, links: [{ url: 'https://t.co/abc' }] };
    const result = parseRawBookmark(bad);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.issues.some((i) => i.path[0] === 'links')).toBe(true);
  });

  test('a quoted post carries its own expanded links', () => {
    const quoting: RawBookmark = {
      ...richX,
      quoted: {
        sourceId: '1700000000000000000',
        text: 'read this https://t.co/xyz',
        links: [{ url: 'https://t.co/xyz', expandedUrl: 'https://github.com/foo/bar' }],
      },
    };
    const result = parseRawBookmark(quoting);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.quoted?.links?.[0]?.expandedUrl).toBe('https://github.com/foo/bar');
  });
});

describe('RawBookmark: the untrimmed original (ADR-0053)', () => {
  test('carries the platform text beside what the reader saw', () => {
    const reply: RawBookmark = {
      platform: 'x',
      sourceId: '1',
      text: 'the actual words',
      fullText: '@someone the actual words https://t.co/abc',
    };
    const result = parseRawBookmark(reply);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.fullText).toContain('@someone');
    expect(result.value.text).toBe('the actual words');
  });

  test('is optional — a post X did not trim carries only its text', () => {
    const result = parseRawBookmark({ platform: 'x', sourceId: '2', text: 'untouched' });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.fullText).toBeUndefined();
  });

  test('a quoted post keeps its own original too', () => {
    const result = parseRawBookmark({
      platform: 'x',
      sourceId: '3',
      quoted: { sourceId: '4', text: 'the quote', fullText: '@x the quote https://t.co/y' },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.quoted?.fullText).toContain('@x');
  });
});
