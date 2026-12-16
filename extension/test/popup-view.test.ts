import { test, expect, describe } from 'bun:test';

import { emptyStatus } from '../lib/messages';
import { viewFor } from '../lib/popup-view';

// The popup's screen choice. It used to live inside `render()`, which also
// started and stopped the 1s poll — so neither could be asserted, and a command
// had to reach in and clear the renderer's own interval to keep a result screen
// from being wiped.

describe('viewFor — which screen', () => {
  test('a run in progress wins over everything', () => {
    expect(viewFor(emptyStatus({ running: true, appOpen: true })).screen).toEqual({ kind: 'running' });
    // Even against a closed app: a run that is going is the more useful truth,
    // and its Cancel has to stay reachable.
    expect(viewFor(emptyStatus({ running: true, appOpen: false })).screen).toEqual({ kind: 'running' });
  });

  test('a replay shows the replay screen', () => {
    expect(viewFor(emptyStatus({ replaying: true, appOpen: true })).screen).toEqual({
      kind: 'replaying',
    });
  });

  test('a closed desktop asks the reader to open it', () => {
    expect(viewFor(emptyStatus({ appOpen: false })).screen).toEqual({ kind: 'app-closed' });
  });

  test('otherwise: the chooser', () => {
    expect(viewFor(emptyStatus({ appOpen: true })).screen).toEqual({ kind: 'chooser' });
  });

  test('running beats replaying if both are somehow set', () => {
    expect(viewFor(emptyStatus({ running: true, replaying: true })).screen).toEqual({
      kind: 'running',
    });
  });
});

describe('viewFor — the other sources', () => {
  test('Chrome Import and Periodic Check show in every idle state', () => {
    expect(viewFor(emptyStatus({ appOpen: true })).showSources).toBe(true);
    // Including when the desktop is closed: the import's own gating lives in the
    // SW, and hiding the section would just look broken.
    expect(viewFor(emptyStatus({ appOpen: false })).showSources).toBe(true);
  });

  test('and are hidden while a run or replay is in flight', () => {
    expect(viewFor(emptyStatus({ running: true })).showSources).toBe(false);
    expect(viewFor(emptyStatus({ replaying: true })).showSources).toBe(false);
  });
});

describe('viewFor — polling', () => {
  test('polls while a run or replay is live', () => {
    expect(viewFor(emptyStatus({ running: true })).poll).toBe(true);
    expect(viewFor(emptyStatus({ replaying: true })).poll).toBe(true);
  });

  test('polls while a queued backlog drains, so the count visibly goes down', () => {
    expect(viewFor(emptyStatus({ appOpen: true, queued: 3 })).poll).toBe(true);
  });

  test('stops once idle with nothing queued', () => {
    expect(viewFor(emptyStatus({ appOpen: true })).poll).toBe(false);
    expect(viewFor(emptyStatus({ appOpen: false })).poll).toBe(false);
  });
});

describe('viewFor — the connection line', () => {
  test('carries what the header needs and nothing else', () => {
    expect(
      viewFor(emptyStatus({ appOpen: true, versionMismatch: true, queued: 2 })).connection,
    ).toEqual({ open: true, versionMismatch: true, queued: 2 });
  });
});

describe('viewFor — the redesign states (2026-12-15)', () => {
  const now = 1_000_000;

  test('the consent question beats everything but a closed app and a run', () => {
    expect(viewFor(emptyStatus({ appOpen: true, pairing: 'pending', pairCode: 'K7Q3' }), now).screen).toEqual({
      kind: 'approval',
      code: 'K7Q3',
    });
    expect(viewFor(emptyStatus({ appOpen: false, pairing: 'pending' }), now).screen).toEqual({ kind: 'app-closed' });
    expect(viewFor(emptyStatus({ appOpen: true, pairing: 'denied' }), now).screen).toEqual({ kind: 'denied' });
  });

  test('a version mismatch and a stopped import are errors', () => {
    expect(viewFor(emptyStatus({ appOpen: true, versionMismatch: true }), now).screen).toEqual({
      kind: 'error',
      reason: 'version',
    });
    expect(viewFor(emptyStatus({ appOpen: true, lastError: 'signed_out' }), now).screen).toEqual({
      kind: 'error',
      reason: 'signed_out',
    });
  });

  test('a fresh capture shows saving, saved or not saved, then settles', () => {
    const at = now - 1_000;
    expect(viewFor(emptyStatus({ appOpen: true, lastCapture: { state: 'saving', at, label: null } }), now).screen).toEqual({
      kind: 'saving',
      label: null,
    });
    expect(
      viewFor(emptyStatus({ appOpen: true, lastCapture: { state: 'saved', at, label: '@a' } }), now).screen,
    ).toEqual({ kind: 'saved', label: '@a' });
    expect(viewFor(emptyStatus({ appOpen: true, lastCapture: { state: 'failed', at, label: null } }), now).screen).toEqual({
      kind: 'error',
      reason: 'failed',
    });
    const old = now - 60_000;
    expect(viewFor(emptyStatus({ appOpen: true, lastCapture: { state: 'saved', at: old, label: null } }), now).screen).toEqual({
      kind: 'chooser',
    });
  });

  test('no imports are offered while Siraf is deciding, or has said no', () => {
    expect(viewFor(emptyStatus({ appOpen: true, pairing: 'pending' }), now).showSources).toBe(false);
    expect(viewFor(emptyStatus({ appOpen: true, pairing: 'denied' }), now).showSources).toBe(false);
  });
});
