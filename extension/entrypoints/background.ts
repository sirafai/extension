// Background service worker (ADR-0026 / ADR-0035) — the BINDING layer.
//
// Nothing here decides anything. Every rule lives in a chrome-free module with
// its own tests, and this file connects them to the `chrome.*` surface:
//
//   Delivery      the native port, Offline Queue, drain/ack, liveness probe
//   IngestRuns    the run lifecycle: single-flight, app-open precondition,
//                 progress, cancel, one stop vocabulary, one sentence at the end
//   TabDriver     the tabs Siraf opens and drives, their roles, and the
//                 acquisition deadline (plus the keep-alive that deadline needs)
//   createRouter  one dispatch table, one reply protocol
//   periodic-check / chrome-import / chrome-realtime   the per-feature brains
//
// That split is the point: what used to be ~480 lines of orchestration inside
// `defineBackground(() => {…})` — closed over, exported nowhere, reachable by no
// test — is now a few dozen lines of wiring over modules a test can drive.

import { defineBackground } from 'wxt/utils/define-background';
import { PROTOCOL_VERSION } from '@siraf/contracts';
import { X_BOOKMARKS_URL } from '../lib/routes/x';

import { Delivery } from '../lib/delivery';
import type { DeliveryPort } from '../lib/delivery';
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
  isBackfillBatch,
  isBackfillDone,
  isBackfillProgress,
  isBackfillStart,
  isCaptureMessage,
  isPeriodicPage,
  isReplayStart,
  isReplayTemplate,
} from '../lib/messages';
import type { BackfillStatus, BackfillTarget, ReadyReply, StartResult } from '../lib/messages';
import { createRouter } from '../lib/router';
import type { Routes } from '../lib/router';
import { IngestRuns, toOutcome } from '../lib/ingest-run';
import type { RunNotice, RunOutcome } from '../lib/ingest-run';
import { TabDriver } from '../lib/designated-tab';
import { runChromeImport } from '../lib/chrome-import';
import { handleCreated, handleImportEnded, isRealtimeEnabled } from '../lib/chrome-realtime';
import {
  acquireViaReplay,
  isPeriodicEnabled,
  markIngested,
  periodicEnabledKey,
  runPeriodicCheck,
  type PeriodicCheckDeps,
} from '../lib/periodic-check';
import { chromeStore } from '../lib/chrome-store';
import { chromeRegistrationDeps, reconcile as reconcilePinterest } from '../lib/pinterest-registration';
import { PINTEREST_KEY } from '../lib/pinterest-switch';
import { EXPERIMENTAL } from '../lib/flags';
import { isBookmarksUrl } from '../lib/x-safety';
import { t } from '../lib/i18n';
import type { ReplayTemplate } from '../lib/replay';
import { identity } from '../lib/install-id';
import { delivered, failed, publicOf, saving } from '../lib/capture-signal';
import type { SignalState } from '../lib/capture-signal';
import { SETTLE_MS } from '../lib/popup-view';
import type { FileAck, MediaAck } from '@siraf/contracts';
import { SAVE, isMediaRequest, isSaveFile, isSaveRequest } from '../lib/messages';
import type { MediaResult, SaveOutcome, SaveResult } from '../lib/messages';
import { FILE_MAX_BYTES, bytesToBase64, captureName, pageBookmark } from '../lib/screen-capture';
import { captureFullPage, captureRegion, captureVisible, readPage, toast } from '../lib/tab-capture';
import { direction } from '../lib/i18n';
import { captureWanted } from '../lib/source-switch';
import { platformOf, type CaptureItem } from '../lib/raw-capture';
import { X_FOLLOWUPS, X_PROBE, isProbe } from '../lib/messages';

// The installed app first, then a dev instance (ADR-0034, amended 2026-12-10):
// one sideloaded build reaches whichever is open, and the installed app wins
// when both are.
const HOSTS = ['com.siraf.host', 'com.siraf.host.dev'] as const;
const CONN_CACHE_MS = 3_000; // reuse a very-recent liveness result instead of re-probing

// Periodic Check (S8.2). A `periodInMinutes`-only alarm → the first fire is
// interval-delayed, so it never runs on browser startup (ADR-0015).
const PERIODIC_ALARM = 'siraf:periodic:x';
const PERIODIC_INTERVAL_MIN = 4 * 60; // ~4h, conservative (ADR-0015)
const PERIODIC_INTERVAL_MS = PERIODIC_INTERVAL_MIN * 60_000;
const PERIODIC_LAST_KEY = 'siraf:x:periodic:lastCheck';
const PERIODIC_TAB_TIMEOUT_MS = 30_000; // no Bookmarks page in time (slow / signed-out) → []
const PERIODIC_CAP = 50; // experimental replay: newest-N depth cap (desktop dedups knowns)
const SIGNAL_KEY = 'siraf:lastCapture'; // chrome.storage.session — outlives a sleeping worker

export default defineBackground(() => {
  // --- chrome bindings the modules are given ---------------------------------

  const setBadge = (text: string): void => void chrome.action.setBadgeText({ text });

  function notify(message: string): void {
    // A real packaged icon — Chrome's notifications API rejects a 1×1/empty iconUrl
    // ("Unable to download all specified images"). `.catch` swallows the ASYNC
    // rejection (a try/catch around a fire-and-forget create does not).
    void chrome.notifications
      .create({ type: 'basic', iconUrl: chrome.runtime.getURL('icon.png'), title: 'Siraf', message })
      .catch((error) => console.debug('[siraf] notify failed:', error));
  }

  // --- the popup's last capture + last run error ----------------------------

  let signal: SignalState | null = null;
  const signalLoaded = chrome.storage.session
    .get(SIGNAL_KEY)
    .then((record) => {
      signal ??= (record[SIGNAL_KEY] as SignalState | undefined) ?? null;
    })
    .catch(() => undefined);
  function setSignal(next: SignalState | null): void {
    if (next === signal) return;
    signal = next;
    void chrome.storage.session.set({ [SIGNAL_KEY]: next }).catch(() => undefined);
  }

  /** Why the last run stopped, when it was not the reader's choice — fresh for
   *  as long as a saved capture is. */
  let runError: { reason: NonNullable<BackfillStatus['lastError']>; at: number } | null = null;

  /** The one place a run's outcome becomes a sentence — in the reader's language. */
  function say(notice: RunNotice): void {
    if (notice.kind === 'app-closed') {
      notify(t('notify.openFirst'));
      return;
    }
    const { run, outcome, imported } = notice;
    runError =
      outcome === 'signed_out' || outcome === 'challenge' || outcome === 'rate_limited'
        ? { reason: outcome, at: Date.now() }
        : outcome === 'error'
          ? { reason: 'failed', at: Date.now() }
          : null;
    switch (outcome) {
      case 'canceled':
        notify(t('notify.canceled', { imported }));
        return;
      case 'signed_out':
        notify(t('notify.signedOut'));
        return;
      case 'challenge':
        notify(t('notify.challenge'));
        return;
      case 'rate_limited':
        notify(t('notify.rateLimited'));
        return;
      case 'error':
        notify(t('notify.failed'));
        return;
      case 'completed':
        if (run === 'chrome-import') notify(t('notify.chromeDone', { count: imported }));
        else if (run === 'replay') notify(t('notify.replayDone', { count: imported }));
        else if (imported > 0) notify(t('notify.backfillDone', { count: imported }));
        else notify(t('notify.backfillEmpty'));
    }
  }

  // --- delivery (owns the native port + Offline Queue + drain/ack + probe) ---

  const delivery = new Delivery({
    store: chromeStore,
    hostName: HOSTS,
    // The connect consent (ADR-0060): every hello names this install.
    identity: () =>
      identity(chromeStore, (navigator as { userAgentData?: { brands?: { brand: string }[] } }).userAgentData?.brands),
    onDelivered: (items) => setSignal(delivered(signal, items, Date.now())),
    // What the app asked to be fetched next (ADR-0061): one x.com tab does it,
    // in the reader's own session — the one in front if there is one.
    onFollowUps: (followUps) => {
      void chrome.tabs
        .query({ url: 'https://x.com/*' })
        .then((open) => {
          const tab = open.find((t) => t.active) ?? open[0];
          if (tab?.id !== undefined) {
            void chrome.tabs.sendMessage(tab.id, { type: X_FOLLOWUPS, ...followUps }).catch(() => undefined);
          }
        })
        .catch(() => undefined);
    },
    // The ONE place chrome.runtime is bound to a port — Delivery itself stays
    // chrome-free (and testable). `connectNative` can throw; Delivery catches it.
    connect: (host): DeliveryPort => {
      const port = chrome.runtime.connectNative(host);
      return {
        postMessage: (message) => port.postMessage(message),
        disconnect: () => port.disconnect(),
        onMessage: { addListener: (cb) => port.onMessage.addListener((m) => cb(m)) },
        onDisconnect: {
          addListener: (cb) =>
            port.onDisconnect.addListener(() => {
              const error = chrome.runtime.lastError;
              if (error) console.warn('[siraf] native port closed — is Siraf open?', error.message ?? '');
              cb();
            }),
        },
      };
    },
    onOverflow: (droppedTotal) => {
      if (!runs.isRunning()) setBadge('!'); // never silent (recorded as siraf:queue:dropped)
      notify(t('notify.queueFull', { count: droppedTotal }));
    },
  });

  // --- the run lifecycle + the tabs runs drive -------------------------------

  // "Open" for a run means open AND allowed: a direct send the desktop would
  // refuse has no queue behind it, so the run must not start.
  const runs = new IngestRuns({
    probeAppOpen: async () => {
      const conn = await delivery.probe();
      return conn.open && (conn.pairing ?? 'approved') === 'approved';
    },
    setBadge,
    notify: say,
  });

  const tabs = new TabDriver<CaptureItem[]>({
    create: async (url, active) => (await chrome.tabs.create({ url, active })).id ?? null,
    remove: (tabId) => void chrome.tabs.remove(tabId).catch(() => {}),
    schedule: (ms, fn) => {
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    },
    // A pending timer does NOT hold an MV3 worker open; a `chrome.*` call resets
    // its idle countdown. Without this the 30s acquisition deadline can outlive
    // the worker that is waiting on it.
    keepAlive: () => void chrome.runtime.getPlatformInfo(),
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    const { was } = tabs.closed(tabId, []);
    // The reader closed the tab mid-run — the same thing Cancel means.
    if (was === 'backfill') endBackfill('canceled');
  });

  /** Forget the backfill tab and its handshake state, and end the run once. */
  function endBackfill(outcome: Parameters<typeof runs.finish>[0], imported?: number): void {
    runs.finish(outcome, imported);
    tabs.unbind();
    backfillTarget = null;
    backfillBegun = false;
  }

  // --- Chrome-bookmarks Real-time Capture (opt-in / default-off, ADR-0037) ---
  // onCreated fires for EVERY new bookmark; the brain no-ops until the user opts
  // in via the popup toggle. A folder creation (no url) maps to nothing.
  chrome.bookmarks.onCreated.addListener((_id, node) => {
    handleCreated(node, {
      isEnabled: () => isRealtimeEnabled(chromeStore),
      getParent: async (parentId) => {
        if (parentId === undefined) return undefined;
        try {
          const [parent] = await chrome.bookmarks.get(parentId);
          return parent;
        } catch {
          // Parent gone (a create-then-delete race) — still capture the bookmark,
          // just without a folder tag, rather than dropping it.
          return undefined;
        }
      },
      // durable — survives a closed app; the popup shows it as "Saving…" until acked
      deliver: (items) => {
        if (items[0]) setSignal(saving(items[0], Date.now()));
        return delivery.deliverDurable(items);
      },
    }).catch((error) => console.warn('[siraf] chrome onCreated failed:', error));
  });
  // Chrome suppresses onCreated during a bulk import → nudge a Batch Import.
  chrome.bookmarks.onImportEnded.addListener(() => {
    handleImportEnded({
      isEnabled: () => isRealtimeEnabled(chromeStore),
      notify: () => notify(t('notify.chromeImportNudge')),
    }).catch((error) => console.warn('[siraf] chrome onImportEnded failed:', error));
  });

  // --- Periodic Check coordination (S8.2, ADR-0015 / ADR-0035) ---------------

  /**
   * How the store build acquires: open a BACKGROUND bookmarks tab, let the
   * orchestrator report the first auto-loaded page (no scroll), close the tab.
   * The experimental build replaces this with Active Replay (no tab) below.
   */
  let acquire = async (): Promise<CaptureItem[]> => {
    if (tabs.acquiring) return []; // one check at a time
    return tabs.acquire({
      url: X_BOOKMARKS_URL,
      active: false,
      timeoutMs: PERIODIC_TAB_TIMEOUT_MS,
      empty: [],
    });
  };

  const periodicDeps: PeriodicCheckDeps = {
    now: () => Date.now(),
    intervalMs: PERIODIC_INTERVAL_MS,
    isEnabled: () => isPeriodicEnabled(chromeStore, 'x'),
    probeAppReachable: async () => {
      const conn = await delivery.probe();
      return conn.open && (conn.pairing ?? 'approved') === 'approved';
    },
    // The store build can't cheaply check X login (no `cookies` perm), so assume
    // live — a signed-out session yields no Bookmarks page and the acquisition
    // times out to [] (one wasted background tab per interval, at most). The
    // experimental build (which harvests creds) can check the session properly.
    isSessionLive: async () => true,
    getLastCheckAt: () => chromeStore.get<number>(PERIODIC_LAST_KEY),
    setLastCheckAt: (time) => chromeStore.set(PERIODIC_LAST_KEY, time),
    // Indirect on purpose: the experimental block below swaps `acquire`, and a
    // closure reads the CURRENT one rather than the one captured at construction.
    acquire: () => acquire(),
    forward: (items) => delivery.deliverDirect(items),
  };

  // Reconcile the alarm with the opt-in. Called on every SW wake AND on toggle, so
  // it must only CREATE WHEN ABSENT: `chrome.alarms.create` replaces a same-name
  // alarm and RESETS its countdown — and MV3 SWs wake constantly (every x.com load,
  // popup open, bookmark, storage write), so re-creating each wake would push the
  // ~4h first fire forward forever and the check would never run. Toggle-off clears;
  // a fresh toggle-on (no alarm present) then creates a clean countdown.
  async function syncPeriodicAlarm(): Promise<void> {
    if (await isPeriodicEnabled(chromeStore, 'x')) {
      if (!(await chrome.alarms.get(PERIODIC_ALARM))) {
        await chrome.alarms.create(PERIODIC_ALARM, { periodInMinutes: PERIODIC_INTERVAL_MIN });
      }
    } else {
      await chrome.alarms.clear(PERIODIC_ALARM);
    }
  }

  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name !== PERIODIC_ALARM) return;
    void runPeriodicCheck(periodicDeps).catch((error) =>
      console.warn('[siraf] periodic check failed:', error),
    );
  });

  void syncPeriodicAlarm(); // reconcile the alarm with the persisted opt-in on SW start

  // The popup toggles the opt-in by writing the store flag (like Real-time
  // Capture); react to it so the alarm is created/cleared without a message.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && periodicEnabledKey('x') in changes) void syncPeriodicAlarm();
  });

  // Pinterest (ADR-0055): the content scripts exist only while the switch is on
  // AND Chrome's site permission is held. One rule, re-applied on every event
  // that could change either, and at start-up (an update clears nothing it need
  // not, but a revoked permission must not leave a script behind).
  const syncPinterest = (): void => {
    void reconcilePinterest(chromeRegistrationDeps(chromeStore)).catch((error) =>
      console.warn('[siraf] pinterest registration failed:', error),
    );
  };
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && PINTEREST_KEY in changes) syncPinterest();
  });
  chrome.permissions.onAdded.addListener(syncPinterest);
  chrome.permissions.onRemoved.addListener(syncPinterest);
  chrome.runtime.onInstalled.addListener(syncPinterest);
  chrome.runtime.onStartup.addListener(syncPinterest);

  // Reveal a platform's Periodic Check toggle after its first ingest. In-memory
  // guard so a backfill of thousands doesn't re-write the flag per batch.
  const markedIngested = new Set<string>();
  function noteIngested(platform: string): void {
    if (markedIngested.has(platform)) return;
    markedIngested.add(platform);
    void markIngested(chromeStore, platform).catch(() => {});
  }

  // --- the routing table -----------------------------------------------------

  async function status(): Promise<BackfillStatus> {
    // Cached last-known state if a port event confirmed it very recently, OR while
    // a run is going (its forwards keep the cache warm) — the popup polls every
    // second during a run, so probing each time would spawn a relay process per
    // second. Otherwise a single one-shot probe.
    const last = delivery.lastStatus();
    const fresh = Date.now() - last.at < CONN_CACHE_MS;
    const conn = fresh || runs.isRunning() ? last : await delivery.probe();
    const queued = await delivery.queued();
    if (conn.open && queued > 0) delivery.flush(); // reopened with a backlog → flush

    await signalLoaded;
    const run = runs.current();
    const replaying = run?.kind === 'replay';
    const pairing = conn.pairing ?? 'approved';
    const now = Date.now();
    return emptyStatus({
      appOpen: conn.open,
      versionMismatch: conn.protocolVersion !== undefined && conn.protocolVersion !== PROTOCOL_VERSION,
      pairing,
      pairCode: pairing === 'pending' ? (conn.pairCode ?? null) : null,
      lastCapture: publicOf(signal),
      library: conn.open && pairing === 'approved' ? (conn.library ?? null) : null,
      lastError: runError && now - runError.at < SETTLE_MS && !run ? runError.reason : null,
      queued,
      running: run?.kind === 'backfill',
      imported: replaying ? 0 : (run?.progress.imported ?? 0),
      scanned: replaying ? 0 : (run?.progress.scanned ?? 0),
      replaying,
      replayImported: replaying ? run.progress.imported : 0,
    });
  }

  /** Open the bookmarks tab and hand the run to the orchestrator inside it. */
  async function startBackfill(target: BackfillTarget): Promise<StartResult> {
    const slot = await runs.start('backfill');
    // `busy` used to answer `{ ok: true }`, so the popup repainted the chooser
    // and the button looked like it had done nothing at all.
    if (slot === 'busy') return { ok: false, reason: 'busy' };
    if (slot === 'app-closed') return { ok: false, reason: 'app-closed' };
    // Armed BEFORE the tab exists: the handshake is the tab's first act, and a
    // target that arrives after it would answer `none` and strand the run.
    backfillTarget = target;
    backfillBegun = false;
    // `tabs.create` can REJECT (no window, a policy-blocked URL, the browser
    // shutting down), not just resolve without an id. An escaping rejection
    // would leave the run slot taken forever: the badge stuck at 0, the popup
    // reporting a run that is not happening, and every later run refused
    // `busy` until the worker restarts.
    let tabId: number | null = null;
    try {
      tabId = await tabs.bind(X_BOOKMARKS_URL);
    } catch (error) {
      console.warn('[siraf] could not open the bookmarks tab:', error);
    }
    if (tabId === null) {
      endBackfill('error');
      return { ok: false };
    }
    return { ok: true };
  }

  // The target the bound tab is told on its READY handshake, and whether it has
  // already been told (a reload of a bound tab means the run was interrupted).
  let backfillTarget: BackfillTarget | null = null;
  let backfillBegun = false;

  const routes: Routes = {
    [CAPTURE_MESSAGE]: (message) => {
      if (!isCaptureMessage(message)) return undefined;
      const bookmark = message.bookmark;
      const platform = platformOf(bookmark);
      // The popup's per-platform switch (popup v2 settings): off drops it here.
      void captureWanted(chromeStore, platform).then((wanted) => {
        if (!wanted) return;
        setSignal(saving(bookmark, Date.now()));
        void delivery.deliverDurable([bookmark]).catch(() => setSignal(failed(signal, Date.now())));
        noteIngested(platform); // reveal that platform's Periodic Check toggle
      });
      return undefined;
    },

    [READY]: (_message, sender): ReadyReply => {
      // Any x.com page load is a chance to flush a queued backlog — so you don't
      // have to open the popup after reopening Siraf (no alarms/polling, A+ set).
      void delivery.queued().then((n) => {
        if (n > 0) delivery.flush();
      });

      const role = tabs.roleOf(sender.tabId);
      if (role === 'backfill' && backfillTarget !== null) {
        if (backfillBegun) {
          endBackfill('canceled'); // a reloaded bound tab = an interrupted run
          return { role: 'none' };
        }
        backfillBegun = true;
        return { role: 'backfill', target: backfillTarget };
      }
      if (role === 'periodic') return { role: 'periodic' };
      return { role: 'none' };
    },

    // A Bookmarks page browsed by hand, for the app's follow-ups only (ADR-0061).
    // Direct: with Siraf closed there is nobody to ask, and nothing is lost.
    [X_PROBE]: (message) => {
      if (isProbe(message) && delivery.lastStatus().open) delivery.deliverDirect([message.item]);
      return undefined;
    },

    [PERIODIC.page]: (message, sender) => {
      if (isPeriodicPage(message)) tabs.report(sender.tabId, message.items);
      return undefined;
    },

    [BACKFILL.status]: () => status(),

    // Guarded, not cast. The popup is the sender that can put anything in a
    // message, and a `start` with no `target` used to reach `startBackfill`,
    // take the run slot, and open a tab whose handshake handed the orchestrator
    // `target: undefined`.
    [BACKFILL.start]: (message): Promise<StartResult> | StartResult =>
      isBackfillStart(message)
        ? startBackfill(message.target)
        : { ok: false, reason: 'app-closed' },

    [BACKFILL.cancel]: () => {
      // One cancel for every run kind — the second listener that used to handle
      // this separately for replay is gone.
      const run = runs.current();
      if (!run) return { ok: true };
      runs.cancel();

      if (run.kind === 'backfill') {
        const boundTab = tabs.boundTabId();
        if (boundTab !== null) {
          void chrome.tabs.sendMessage(boundTab, { type: BACKFILL.abort }).catch(() => {
            /* tab already gone */
          });
        }
        // End it here rather than waiting for the tab's `done`: a closed or
        // unresponsive tab would otherwise hold the run slot forever. A `done`
        // that does arrive later finds no active run and is a no-op.
        endBackfill('canceled');
      }
      // A replay has no tab to answer for it — it polls `canceled` and finishes
      // itself, so the slot is released by the loop that owns it.
      return { ok: true };
    },

    [CHROME.import]: async () => {
      const slot = await runs.start('chrome-import');
      if (slot !== 'started') {
        return { ok: false, imported: 0, reason: slot === 'busy' ? 'busy' : 'app-closed' };
      }
      try {
        const result = await runChromeImport({
          // `runs.start` already probed; this is the brain's own precondition.
          isAppOpen: async () => true,
          getTree: () => chrome.bookmarks.getTree(),
          deliver: (items) => delivery.deliverDirect(items),
        });
        runs.progress({ imported: result.imported });
        runs.finish(result.ok ? 'completed' : 'error', result.imported);
        return result;
      } catch (error) {
        console.warn('[siraf] chrome import failed:', error);
        runs.finish('error', 0);
        return { ok: false, imported: 0, reason: 'app-closed' };
      }
    },

    [BACKFILL.batch]: (message, sender) => {
      if (!isBackfillBatch(message) || tabs.roleOf(sender.tabId) !== 'backfill') return undefined;
      console.info('[siraf] backfill → desktop:', message.items.length, 'item(s)');
      delivery.deliverDirect(message.items);
      noteIngested('x'); // Batch Backfill is X → reveal its Periodic Check toggle
      return undefined;
    },

    [ARTICLE.batch]: (message) => {
      // Article bodies (ADR-0053) arrive from the x.com tab on their own
      // schedule, long after the save that carried the stub. Durable, because
      // that is a path the desktop may well be closed on.
      if (isArticleBatch(message) && message.items.length > 0) {
        void delivery.deliverDurable(message.items);
      }
      return undefined;
    },

    [BACKFILL.progress]: (message, sender) => {
      if (!isBackfillProgress(message) || tabs.roleOf(sender.tabId) !== 'backfill') return undefined;
      runs.progress({ imported: message.imported, scanned: message.scanned });
      return undefined;
    },

    [BACKFILL.done]: (message, sender) => {
      if (!isBackfillDone(message) || tabs.roleOf(sender.tabId) !== 'backfill') return undefined;
      endBackfill(toOutcome(message.reason), message.imported);
      return undefined;
    },
  };

  // EXPERIMENTAL Active-Replay (ADR-0035) — reached only via this gate and a dynamic
  // import, so the store build dead-code-eliminates the entire path: no replay code,
  // no extra permissions. Sideload `wxt build --mode experimental`.
  //
  // Its handlers join the SAME routing table rather than registering a second
  // listener, so `BACKFILL.cancel` has one meaning instead of depending on Chrome
  // dispatching to every listener.
  if (EXPERIMENTAL) {
    let replayTemplate: ReplayTemplate | null = null;

    // Experimental Periodic Check acquisition: fetch the newest slice via Active
    // Replay — no tab. Reuses the same brain + schedule; only acquisition differs.
    // Shares the run slot with the manual Replay import so the two never run
    // concurrent credentialed loops against X.
    acquire = async () => {
      if (!replayTemplate) return [];
      if (await runs.start('replay') !== 'started') return [];
      const { runReplay } = await import('../lib/replay');
      let outcome: RunOutcome = 'completed';
      let collected: CaptureItem[] = [];
      try {
        collected = await acquireViaReplay({
          template: replayTemplate,
          cap: PERIODIC_CAP,
          runReplay,
          keepAlive: () => void chrome.runtime.getPlatformInfo(),
          shouldStop: () => runs.canceled,
          // The stop reason is the point: finishing every scheduled tick as
          // 'completed' announced a successful replay of 0 bookmarks every four
          // hours, and said the same thing after a rate-limit or a challenge.
          onOutcome: (reason) => {
            outcome = toOutcome(reason);
          },
        });
      } catch (error) {
        console.warn('[siraf] periodic replay failed:', error);
        outcome = 'error';
      } finally {
        // A scheduled tick is background work the reader did not ask for: it
        // reports through the run's count, and only says something when it has
        // something to say.
        runs.progress({ imported: collected.length });
        runs.finish(outcome, collected.length, {
          announce: collected.length > 0 || outcome !== 'completed',
        });
      }
      return collected;
    };

    routes[REPLAY.template] = (message) => {
      if (!isReplayTemplate(message)) return undefined;
      // Only trust an x.com GraphQL Bookmarks URL — a forged same-origin template
      // must not turn the SW into a credentialed fetch to an arbitrary origin. The
      // gate is the SHARED `isBookmarksUrl` (lib/x-safety), so this security check
      // can't drift from the one replay itself uses.
      if (isBookmarksUrl(message.template.url)) {
        replayTemplate = message.template;
        console.info('[siraf] replay template captured');
      } else {
        console.warn('[siraf] replay template rejected — not an x.com Bookmarks URL:', message.template.url);
      }
      return undefined;
    };

    routes[REPLAY.start] = async (message): Promise<StartResult> => {
      if (!isReplayStart(message)) return { ok: false, reason: 'app-closed' };
      if (!replayTemplate) {
        notify(t('notify.replayNeedsTemplate'));
        return { ok: false, reason: 'app-closed' };
      }
      const slot = await runs.start('replay');
      if (slot === 'busy') return { ok: false, reason: 'busy' };
      if (slot === 'app-closed') return { ok: false, reason: 'app-closed' };

      const template = replayTemplate;
      const target = message.target;
      // Run in the BACKGROUND — answer the popup immediately so it can poll the
      // replaying state (progress + Cancel); don't block the reply on the run.
      void (async () => {
        try {
          const { runReplay } = await import('../lib/replay');
          const outcome = await runReplay({
            template,
            target,
            forward: (items) => delivery.deliverDirect(items),
            onProgress: (imported) => runs.progress({ imported }),
            shouldStop: () => runs.canceled,
            keepAlive: () => void chrome.runtime.getPlatformInfo(),
          });
          noteIngested('x');
          runs.finish(toOutcome(outcome.reason), outcome.imported);
        } catch (error) {
          console.warn('[siraf] active replay error:', error);
          runs.finish('error');
        }
      })();
      return { ok: true };
    };
  }

  // --- popup v2: captures, files, media --------------------------------------

  /** The tab a capture is about: the one named, or the one in front. */
  async function targetTab(tabId?: number): Promise<chrome.tabs.Tab | null> {
    try {
      if (tabId !== undefined) return await chrome.tabs.get(tabId);
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      return tab ?? null;
    } catch {
      return null;
    }
  }

  /** Hand a file to Siraf and say how it went. Direct: a closed app is told. */
  async function sendFile(name: string, data: string, page?: chrome.tabs.Tab | null): Promise<SaveResult> {
    // base64 is four characters per three bytes
    if (data.length * 0.75 > FILE_MAX_BYTES) return { ok: false, outcome: 'too_large' };
    const reply = await delivery.request<FileAck>(
      (requestId) => ({
        type: 'save_file',
        protocolVersion: PROTOCOL_VERSION,
        requestId,
        name,
        data,
        ...(page?.url && /^https?:/.test(page.url) ? { pageUrl: page.url } : {}),
        ...(page?.title ? { pageTitle: page.title } : {}),
      }),
      'file_ack',
      90_000,
    );
    if ('error' in reply) {
      const outcome: SaveOutcome = reply.error === 'not_paired' ? 'not_paired' : reply.error === 'closed' ? 'closed' : 'failed';
      return { ok: false, outcome };
    }
    if (reply.status === 'stored' || reply.status === 'duplicate' || reply.status === 'tombstoned') {
      return { ok: true, outcome: reply.status };
    }
    return { ok: false, outcome: reply.reason === 'too_large' ? 'too_large' : reply.reason === 'unsupported' ? 'unsupported' : 'failed' };
  }

  const OUTCOME_TEXT: Record<SaveOutcome, Parameters<typeof t>[0]> = {
    stored: 'v2.outStored',
    duplicate: 'v2.outDuplicate',
    tombstoned: 'v2.outTombstoned',
    queued: 'v2.outQueued',
    sent: 'v2.outSent',
    canceled: 'v2.outCanceled',
    not_a_page: 'v2.outNotAPage',
    too_large: 'v2.outTooLarge',
    unsupported: 'v2.outUnsupported',
    closed: 'v2.outClosed',
    not_paired: 'v2.outNotPaired',
    failed: 'v2.outFailed',
  };

  /** One capture, start to end. `announce` draws the result on the page too:
   *  a shortcut and a region have no popup open to say it. */
  async function capture(type: string, tabId: number | undefined, announce: boolean): Promise<SaveResult> {
    const tab = await targetTab(tabId);
    if (tab?.id === undefined) return { ok: false, outcome: 'not_a_page' };
    let result: SaveResult;
    try {
      result = await captureOn(type, tab);
    } catch (error) {
      console.warn('[siraf] capture failed:', error);
      result = { ok: false, outcome: 'failed', detail: error instanceof Error ? error.message : String(error) };
    }
    if (announce && result.outcome !== 'canceled') {
      await toast(tab.id, t(OUTCOME_TEXT[result.outcome]), direction() === 'rtl');
    }
    return result;
  }

  async function captureOn(type: string, tab: chrome.tabs.Tab): Promise<SaveResult> {
    const tabId = tab.id!;
    if (type === SAVE.page || type === SAVE.link) {
      const info = type === SAVE.page ? await readPage(tabId) : null;
      const bookmark = pageBookmark({ url: tab.url ?? '', title: tab.title, ...info }, type === SAVE.page ? 'page' : 'link');
      if (!bookmark) return { ok: false, outcome: 'not_a_page' };
      if (delivery.pairing() === 'denied') return { ok: false, outcome: 'not_paired' };
      setSignal(saving(bookmark, Date.now()));
      await delivery.deliverDurable([bookmark]);
      // Durable: kept for a closed Siraf, sent as soon as it opens.
      return { ok: true, outcome: delivery.lastStatus().open ? 'sent' : 'queued' };
    }
    if (!/^https?:/.test(tab.url ?? '') && type !== SAVE.visible) return { ok: false, outcome: 'not_a_page' };
    // Ask first: there is no queue behind a picture, so do not make one for a
    // Siraf that cannot take it.
    const conn = await delivery.probe();
    if (!conn.open) return { ok: false, outcome: 'closed' };
    if ((conn.pairing ?? 'approved') !== 'approved') return { ok: false, outcome: 'not_paired' };
    const now = new Date();
    if (type === SAVE.visible) {
      const bytes = await captureVisible(tab.windowId);
      return sendFile(captureName('visible', tab.title, now, 'png'), bytesToBase64(bytes), tab);
    }
    if (type === SAVE.region) {
      const bytes = await captureRegion(tabId, tab.windowId, t('v2.regionHint'));
      if (!bytes) return { ok: false, outcome: 'canceled' };
      return sendFile(captureName('region', tab.title, now, 'png'), bytesToBase64(bytes), tab);
    }
    const { bytes, ext } = await captureFullPage(tabId, tab.windowId);
    return sendFile(captureName('page', tab.title, now, ext), bytesToBase64(bytes), tab);
  }

  for (const type of [SAVE.page, SAVE.link, SAVE.visible, SAVE.full]) {
    routes[type] = (message) => (isSaveRequest(message) ? capture(type, message.tabId, false) : undefined);
  }
  // A region is dragged on the page, with the popup closed: answer at once and
  // say the result on the page.
  routes[SAVE.region] = (message) => {
    if (!isSaveRequest(message)) return undefined;
    void capture(SAVE.region, message.tabId, true);
    return { ok: true, outcome: 'sent' } satisfies SaveResult;
  };
  routes[SAVE.file] = (message) => (isSaveFile(message) ? sendFile(message.name, message.data) : undefined);

  // "Download media": is the page in the tab a save whose pictures or video are
  // not on this Mac yet? With `download`, Siraf fetches them, as opening the
  // item would. Only asked of an open Siraf that allows this extension.
  routes[SAVE.media] = async (message): Promise<MediaResult | undefined> => {
    if (!isMediaRequest(message) || !/^https?:/.test(message.url)) return undefined;
    const conn = delivery.lastStatus();
    if (!conn.open || (conn.pairing ?? 'approved') !== 'approved') {
      return { found: false, missing: 0, downloading: false, unreachable: true };
    }
    const reply = await delivery.request<MediaAck>(
      (requestId) => ({ type: 'media', protocolVersion: PROTOCOL_VERSION, requestId, url: message.url, download: message.download }),
      'media_ack',
      10_000,
    );
    if ('error' in reply) return { found: false, missing: 0, downloading: false, unreachable: true };
    return { found: reply.found, missing: reply.missing, downloading: reply.downloading };
  };

  // The keyboard shortcuts (manifest `commands`). The key press is what lets
  // the extension read the tab (`activeTab`).
  const COMMANDS: Record<string, string> = {
    'capture-region': SAVE.region,
    'capture-page': SAVE.full,
    'save-page': SAVE.page,
  };
  chrome.commands.onCommand.addListener((command, tab) => {
    const type = COMMANDS[command];
    if (type) void capture(type, tab?.id, true);
  });

  // Right-click: save the page, or the link under the pointer (popup v2 extra).
  chrome.runtime.onInstalled.addListener(() => {
    chrome.contextMenus.removeAll(() => {
      chrome.contextMenus.create({ id: 'siraf-save-page', title: t('v2.menuPage'), contexts: ['page'] });
      chrome.contextMenus.create({ id: 'siraf-save-link', title: t('v2.menuLink'), contexts: ['link'] });
    });
  });
  chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === 'siraf-save-page') {
      void capture(SAVE.page, tab?.id, true);
      return;
    }
    if (info.menuItemId !== 'siraf-save-link' || !info.linkUrl) return;
    const bookmark = pageBookmark({ url: info.linkUrl, title: info.selectionText }, 'link');
    if (!bookmark) return;
    setSignal(saving(bookmark, Date.now()));
    void delivery.deliverDurable([bookmark]).then(() => {
      if (tab?.id === undefined) return;
      const outcome: SaveOutcome = delivery.lastStatus().open ? 'sent' : 'queued';
      void toast(tab.id, t(OUTCOME_TEXT[outcome]), direction() === 'rtl');
    });
  });

  chrome.runtime.onMessage.addListener(createRouter(routes));
});
