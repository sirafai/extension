import { test, expect, describe } from 'bun:test';

import {
  ARTICLE,
  BACKFILL,
  CAPTURE_MESSAGE,
  CHROME,
  PERIODIC,
  READY,
  REPLAY,
  emptyStatus,
  isArticleBatch,
  isBackfillAbort,
  isBackfillBegin,
  isBackfillBatch,
  isBackfillCancel,
  isBackfillDone,
  isBackfillProgress,
  isBackfillStart,
  isBackfillStatus,
  isCaptureMessage,
  isChromeImport,
  isPeriodicPage,
  isReady,
  isReadyReply,
  isReplayStart,
  isReplayTemplate,
  messageType,
} from '../lib/messages';

// Messages cross a process, so they are untrusted input. Fourteen message types
// used to share three guards between them; everything else was a cast, and the
// popup's traffic — the one sender that could put any string in `type` — was the
// least checked of all.

describe('messageType', () => {
  test('reads a type, or reports there is none', () => {
    expect(messageType({ type: 'a/b' })).toBe('a/b');
    expect(messageType(null)).toBeNull();
    expect(messageType('a string')).toBeNull();
    expect(messageType({})).toBeNull();
    expect(messageType({ type: 7 })).toBeNull();
  });
});

describe('guards accept the real message', () => {
  test.each([
    ['capture', isCaptureMessage, { type: CAPTURE_MESSAGE, bookmark: { platform: 'x', sourceId: '1' } }],
    ['ready', isReady, { type: READY }],
    ['backfill start', isBackfillStart, { type: BACKFILL.start, target: 25 }],
    ['backfill cancel', isBackfillCancel, { type: BACKFILL.cancel }],
    ['backfill begin', isBackfillBegin, { type: BACKFILL.begin, target: 'all' }],
    ['backfill abort', isBackfillAbort, { type: BACKFILL.abort }],
    ['backfill batch', isBackfillBatch, { type: BACKFILL.batch, items: [] }],
    ['backfill progress', isBackfillProgress, { type: BACKFILL.progress, imported: 1, scanned: 2 }],
    ['backfill done', isBackfillDone, { type: BACKFILL.done, reason: 'bottom', imported: 3 }],
    ['backfill status', isBackfillStatus, { type: BACKFILL.status }],
    ['chrome import', isChromeImport, { type: CHROME.import }],
    ['periodic page', isPeriodicPage, { type: PERIODIC.page, items: [] }],
    ['article batch', isArticleBatch, { type: ARTICLE.batch, items: [] }],
    ['replay template', isReplayTemplate, { type: REPLAY.template, template: { url: 'https://x.com', headers: {} } }],
    ['replay start', isReplayStart, { type: REPLAY.start, target: 'all' }],
  ])('%s', (_name, guard, message) => {
    expect((guard as (m: unknown) => boolean)(message)).toBe(true);
  });
});

describe('guards reject what is not the message', () => {
  const junk = [null, undefined, 'string', 7, [], {}, { type: 'siraf/other' }];

  test.each([
    ['capture', isCaptureMessage],
    ['ready', isReady],
    ['backfill batch', isBackfillBatch],
    ['backfill progress', isBackfillProgress],
    ['backfill done', isBackfillDone],
    ['periodic page', isPeriodicPage],
    ['article batch', isArticleBatch],
    ['replay template', isReplayTemplate],
  ])('%s rejects junk', (_name, guard) => {
    for (const value of junk) expect((guard as (m: unknown) => boolean)(value)).toBe(false);
  });

  test('the right type with the wrong payload is still rejected', () => {
    expect(isCaptureMessage({ type: CAPTURE_MESSAGE })).toBe(false);
    expect(isCaptureMessage({ type: CAPTURE_MESSAGE, bookmark: 'nope' })).toBe(false);
    expect(isBackfillBatch({ type: BACKFILL.batch, items: 'nope' })).toBe(false);
    expect(isBackfillProgress({ type: BACKFILL.progress, imported: '1', scanned: 2 })).toBe(false);
    expect(isBackfillDone({ type: BACKFILL.done, reason: 'bottom' })).toBe(false);
    expect(isPeriodicPage({ type: PERIODIC.page })).toBe(false);
    // A forged template with no url must not reach the trust gate at all.
    expect(isReplayTemplate({ type: REPLAY.template, template: {} })).toBe(false);
    expect(isReplayTemplate({ type: REPLAY.template })).toBe(false);
  });
});

describe('the READY handshake', () => {
  // The single most load-bearing message in the extension: its reply decides
  // whether a tab becomes a Batch Backfill driver, a Periodic Check tab, or an
  // ordinary browsing tab. It used to be a bare string literal in two files with
  // its reply shape declared independently on each side.
  test('accepts each role, and nothing else', () => {
    expect(isReadyReply({ role: 'backfill', target: 25 })).toBe(true);
    expect(isReadyReply({ role: 'periodic' })).toBe(true);
    expect(isReadyReply({ role: 'none' })).toBe(true);
    expect(isReadyReply(undefined)).toBe(false);
    expect(isReadyReply({})).toBe(false);
    expect(isReadyReply({ role: 'something-else' })).toBe(false);
    // The old shape, which could claim two roles at once.
    expect(isReadyReply({ begin: true, periodic: true })).toBe(false);
  });
});

describe('emptyStatus', () => {
  test('is the all-zero status', () => {
    expect(emptyStatus()).toEqual({
      appOpen: false,
      versionMismatch: false,
      queued: 0,
      running: false,
      imported: 0,
      scanned: 0,
      replaying: false,
      replayImported: 0,
      pairing: 'approved',
      pairCode: null,
      lastCapture: null,
      lastError: null,
      library: null,
    });
  });

  test('takes overrides, so the three old hand-written copies become one', () => {
    expect(emptyStatus({ appOpen: true, queued: 4 })).toMatchObject({ appOpen: true, queued: 4 });
  });
});
