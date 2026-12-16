import { test, expect, describe } from 'bun:test';
import { pairCode, parseClientMessage } from '@siraf/contracts';

// The Wire Protocol ENVELOPE (ADR-0026): the versioned tagged-union the extension
// sends and the desktop validates. Pure — no framing here (the 4-byte length
// prefix is a desktop-only concern; the extension uses chrome.runtime port which
// frames transparently). Item outcomes are parse-level in S4.

describe('parseClientMessage — inbound envelope', () => {
  test('accepts a hello message carrying the protocol version', () => {
    const r = parseClientMessage({ type: 'hello', protocolVersion: 1 });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.type).toBe('hello');
      if (r.value.type === 'hello') expect(r.value.protocolVersion).toBe(1);
    }
  });

  test('accepts an ingest message and keeps items OPAQUE (one bad item must not fail the envelope)', () => {
    const r = parseClientMessage({
      type: 'ingest',
      protocolVersion: 1,
      requestId: 7,
      items: [{ platform: 'x', sourceId: 'a' }, { junk: true }],
    });
    expect(r.ok).toBe(true);
    if (r.ok && r.value.type === 'ingest') {
      expect(r.value.requestId).toBe(7);
      // The envelope does NOT per-item validate — that's the receiver's parseBatch
      // job (skip-and-collect). So a malformed bookmark survives envelope parsing.
      expect(r.value.items).toHaveLength(2);
    }
  });

  test('rejects an unknown message type', () => {
    expect(parseClientMessage({ type: 'frobnicate' }).ok).toBe(false);
  });

  test('rejects a hello missing its protocolVersion', () => {
    expect(parseClientMessage({ type: 'hello' }).ok).toBe(false);
  });

  test('rejects a non-object', () => {
    expect(parseClientMessage('nope').ok).toBe(false);
    expect(parseClientMessage(null).ok).toBe(false);
  });
});

// The connect consent (ADR-0060): the hello names the install, and both sides
// derive the same short code from it.
describe('connect consent fields', () => {
  test('a hello may carry an install id and a client name', () => {
    const r = parseClientMessage({ type: 'hello', protocolVersion: 4, installId: 'abcdef0123456789', client: 'Chrome' });
    expect(r.ok).toBe(true);
    if (r.ok && r.value.type === 'hello') {
      expect(r.value.installId).toBe('abcdef0123456789');
      expect(r.value.client).toBe('Chrome');
    }
  });

  test('a hello without them still parses (the desktop decides what that means)', () => {
    expect(parseClientMessage({ type: 'hello', protocolVersion: 4 }).ok).toBe(true);
  });

  test('a too-short install id is not an id', () => {
    expect(parseClientMessage({ type: 'hello', protocolVersion: 4, installId: 'x' }).ok).toBe(false);
  });

  test('pairCode is four unambiguous characters, stable for an id', () => {
    const id = '3f2a9c1e-7b44-4d0e-9a51-0c6f2b8d1e77';
    const code = pairCode(id);
    expect(code).toMatch(/^[A-HJKMNP-Z2-9]{4}$/);
    expect(pairCode(id)).toBe(code);
  });

  test('different ids give different codes (in practice)', () => {
    const codes = new Set(Array.from({ length: 200 }, (_v, i) => pairCode(`install-${i}-0000`)));
    expect(codes.size).toBeGreaterThan(195);
  });
});

// Popup v2: files and the media question travel the same envelope.
describe('save_file and media messages', () => {
  test('a save_file carries a name, base64 bytes and the page', () => {
    const r = parseClientMessage({
      type: 'save_file', protocolVersion: 4, requestId: 3, name: 'shot.png', data: 'iVBORw0K', pageUrl: 'https://example.com',
    });
    expect(r.ok).toBe(true);
  });
  test('a save_file with no bytes is refused', () => {
    expect(parseClientMessage({ type: 'save_file', protocolVersion: 4, requestId: 3, name: 'a.png', data: '' }).ok).toBe(false);
  });
  test('a media question names a url and whether to download', () => {
    expect(parseClientMessage({ type: 'media', protocolVersion: 4, requestId: 4, url: 'https://x.com/a/status/1', download: false }).ok).toBe(true);
    expect(parseClientMessage({ type: 'media', protocolVersion: 4, requestId: 4, url: 'https://x.com/a/status/1' }).ok).toBe(false);
  });
});

// Protocol v5 (ADR-0061): raw captures, parsed by the app.
import { isRawCapture, rawCaptureSchema } from '@siraf/contracts';
describe('raw captures', () => {
  test('a raw capture names its source and carries the payload as is', () => {
    const r = rawCaptureSchema.safeParse({ kind: 'raw', source: 'x.tweet', payload: { rest_id: '1' }, context: { tweetId: '1' }, capturedAt: 5 });
    expect(r.success).toBe(true);
  });
  test('an unknown source is refused', () => {
    expect(rawCaptureSchema.safeParse({ kind: 'raw', source: 'tiktok.feed', payload: {}, capturedAt: 5 }).success).toBe(false);
  });
  test('a RawBookmark is not a raw capture; old queued items stay bookmarks', () => {
    expect(isRawCapture({ platform: 'x', sourceId: '1' })).toBe(false);
    expect(isRawCapture({ kind: 'raw' })).toBe(true);
  });
});
