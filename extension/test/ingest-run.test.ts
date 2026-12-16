import { test, expect, describe } from 'bun:test';

import { IngestRuns, toOutcome } from '../lib/ingest-run';
import type { RunNotice } from '../lib/ingest-run';

// The lifecycle every acquisition path shares. It used to be written out once per
// feature inside the service worker's closure — four near-copies of the same
// ladder, none reachable by a test, and already drifted apart on what a stop
// reason is called.

function setup(over: { appOpen?: boolean } = {}) {
  const badges: string[] = [];
  const notices: RunNotice[] = [];
  let probes = 0;
  const runs = new IngestRuns({
    probeAppOpen: async () => {
      probes += 1;
      return over.appOpen ?? true;
    },
    setBadge: (text) => badges.push(text),
    notify: (notice) => notices.push(notice),
  });
  return { runs, badges, notices, probes: () => probes };
}

describe('IngestRuns — taking the slot', () => {
  test('a started run zeroes the counters and shows the badge', async () => {
    const { runs, badges } = setup();
    expect(await runs.start('backfill')).toBe('started');
    expect(runs.current()).toEqual({ kind: 'backfill', progress: { imported: 0, scanned: 0 } });
    expect(badges).toEqual(['0']);
  });

  test('refuses a second run of ANY kind while one is in flight', async () => {
    const { runs } = setup();
    await runs.start('backfill');
    expect(await runs.start('backfill')).toBe('busy');
    // Single-flight is global, not per-kind: there is one badge, one set of
    // counters, one Cancel — and two concurrent credentialed loops against X is
    // what ADR-0014's pacing exists to prevent.
    expect(await runs.start('replay')).toBe('busy');
    expect(runs.current()?.kind).toBe('backfill');
  });

  test('refuses when the desktop is closed, and says so once', async () => {
    const { runs, badges, notices } = setup({ appOpen: false });
    expect(await runs.start('backfill')).toBe('app-closed');
    expect(runs.current()).toBeNull();
    expect(badges).toEqual([]); // nothing to show — the run never began
    expect(notices).toEqual([{ kind: 'app-closed', run: 'backfill' }]);
  });

  test('the slot is released after a finish, so the next run can take it', async () => {
    const { runs } = setup();
    await runs.start('backfill');
    runs.finish('completed');
    expect(runs.current()).toBeNull();
    expect(await runs.start('replay')).toBe('started');
  });

  test('two starts racing take the slot once', async () => {
    const { runs, probes } = setup();
    const [first, second] = await Promise.all([runs.start('backfill'), runs.start('backfill')]);
    expect([first, second].filter((r) => r === 'started')).toHaveLength(1);
    expect(probes()).toBe(1); // the loser never even probed
  });
});

describe('IngestRuns — progress', () => {
  test('tracks the counters and paints the badge', async () => {
    const { runs, badges } = setup();
    await runs.start('backfill');
    runs.progress({ imported: 12, scanned: 40 });
    expect(runs.current()?.progress).toEqual({ imported: 12, scanned: 40 });
    expect(badges.at(-1)).toBe('12');
  });

  test('a partial update leaves the other counter alone', async () => {
    const { runs } = setup();
    await runs.start('replay');
    runs.progress({ imported: 3, scanned: 3 });
    runs.progress({ imported: 5 });
    expect(runs.current()?.progress).toEqual({ imported: 5, scanned: 3 });
  });

  test('progress with no run in flight is ignored, not a crash', () => {
    const { runs, badges } = setup();
    runs.progress({ imported: 9 });
    expect(badges).toEqual([]);
  });
});

describe('IngestRuns — cancel', () => {
  test('cancel is a flag the acquisition loop reads, not a teardown', async () => {
    const { runs, notices } = setup();
    await runs.start('backfill');
    runs.cancel();
    expect(runs.canceled).toBe(true);
    // Still running: the loop that owns the scroll (or the fetch) ends itself and
    // reports, rather than being torn out from under it.
    expect(runs.current()).not.toBeNull();
    expect(notices).toHaveLength(0);

    runs.finish('canceled', 7);
    expect(notices).toEqual([
      { kind: 'run-finished', run: 'backfill', outcome: 'canceled', imported: 7 },
    ]);
  });

  test('a cancel does not leak into the next run', async () => {
    const { runs } = setup();
    await runs.start('backfill');
    runs.cancel();
    runs.finish('canceled');
    await runs.start('replay');
    expect(runs.canceled).toBe(false);
  });

  test('cancel with nothing running does nothing', () => {
    const { runs } = setup();
    runs.cancel();
    expect(runs.canceled).toBe(false);
  });
});

describe('IngestRuns — finishing', () => {
  test('clears the badge and reports what was imported', async () => {
    const { runs, badges, notices } = setup();
    await runs.start('backfill');
    runs.progress({ imported: 5, scanned: 9 });
    expect(runs.finish('completed')).toEqual({ outcome: 'completed', imported: 5 });
    expect(badges.at(-1)).toBe('');
    expect(notices.at(-1)).toEqual({
      kind: 'run-finished',
      run: 'backfill',
      outcome: 'completed',
      imported: 5,
    });
  });

  test('an explicit count wins over the last progress message', async () => {
    const { runs } = setup();
    await runs.start('backfill');
    runs.progress({ imported: 5 });
    // The acquisition path has the authoritative total; the final progress
    // message can lose a race with `done`.
    expect(runs.finish('completed', 6)).toEqual({ outcome: 'completed', imported: 6 });
  });

  test('finishing twice says nothing the second time', async () => {
    const { runs, notices } = setup();
    await runs.start('backfill');
    runs.finish('completed');
    expect(runs.finish('completed')).toBeNull();
    expect(notices).toHaveLength(1);
  });

  test('isRunning answers per kind', async () => {
    const { runs } = setup();
    expect(runs.isRunning()).toBe(false);
    await runs.start('replay');
    expect(runs.isRunning()).toBe(true);
    expect(runs.isRunning('replay')).toBe(true);
    expect(runs.isRunning('backfill')).toBe(false);
  });
});

describe('toOutcome — one vocabulary', () => {
  // Batch Backfill reported five stop reasons and Active Replay seven; they
  // overlapped but disagreed, so one got a hand-written sentence per reason and
  // the other interpolated the raw enum at the reader: "imported 12 (bottom)".
  test('both drivers’ endings map onto the same words', () => {
    expect(toOutcome('bottom')).toBe('completed'); // backfill: reached the end
    expect(toOutcome('limit')).toBe('completed'); // both: got what was asked for
    expect(toOutcome('canceled')).toBe('canceled');
    expect(toOutcome('signed_out')).toBe('signed_out');
    expect(toOutcome('challenge')).toBe('challenge');
    expect(toOutcome('blocked')).toBe('challenge'); // replay's word for the same thing
    expect(toOutcome('rate_limited')).toBe('rate_limited');
    expect(toOutcome('error')).toBe('error');
    expect(toOutcome('network')).toBe('error');
  });

  test('an unrecognised reason never leaks into a sentence', () => {
    expect(toOutcome('some_new_reason_x_invented')).toBe('completed');
  });
});

describe('IngestRuns — who announces', () => {
  // A Batch Backfill or a Replay outlives the popup: it keeps going with nothing
  // on screen, so an OS notification is the only way the reader hears about it. A
  // Chrome Batch Import returns while the popup is still open and reports its
  // count inline — notifying too would say the same thing twice.
  test('a run that outlives the popup announces itself', async () => {
    const { runs, notices } = setup();
    await runs.start('backfill');
    runs.finish('completed', 4);
    expect(notices).toEqual([
      { kind: 'run-finished', run: 'backfill', outcome: 'completed', imported: 4 },
    ]);
  });

  test('a popup-synchronous run stays quiet', async () => {
    const { runs, notices } = setup();
    await runs.start('chrome-import');
    runs.finish('completed', 4);
    expect(notices).toEqual([]);
  });

  test('and stays quiet when it is refused, too', async () => {
    const { runs, notices } = setup({ appOpen: false });
    expect(await runs.start('chrome-import')).toBe('app-closed');
    expect(notices).toEqual([]);
  });

  test('but a refused background run still says so', async () => {
    const { runs, notices } = setup({ appOpen: false });
    await runs.start('replay');
    expect(notices).toEqual([{ kind: 'app-closed', run: 'replay' }]);
  });
});
