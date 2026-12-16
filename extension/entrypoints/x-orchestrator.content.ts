// ISOLATED-world orchestrator (ADR-0035). Two jobs, both driven by the MAIN
// interceptor's tee (nonce + origin guarded) and the unit-tested lib/* logic:
//   1. Real-time capture — Tweet Cache + on CreateBookmark forward a RawBookmark.
//   2. Batch Backfill — when the SW designates this (the bookmarks) tab, run the
//      pure scroll-loop reducer: scroll → await Bookmarks page → emit → repeat.
// This file is the wiring; the decisions live in capture.ts / backfill.ts.

import { defineContentScript } from 'wxt/utils/define-content-script';

import type { RawCapture } from '@siraf/contracts';

import { isXGraphqlUrl, X_OPERATIONS } from '../lib/routes/x';
import { BridgeReceiver } from '../lib/bridge';
import { ResponseCache, rawCapture } from '../lib/raw-capture';
import { interpretIntercept } from '../lib/capture';
import {
  backfillStep,
  initBackfillState,
  scrollDelayMs,
  type BackfillEvent,
  type BackfillTarget,
  type StopReason,
} from '../lib/backfill';
import { createArticleQueue } from '../lib/article-queue';
import { readWebBearer } from '../lib/x-bearer';
import { xAuthHeaders } from '../lib/x-auth';
import {
  ARTICLE,
  BACKFILL,
  CAPTURE_MESSAGE,
  PERIODIC,
  READY,
  REPLAY,
  X_PROBE,
  isBackfillAbort,
  isBackfillBegin,
  isFollowUps,
  isReadyReply,
} from '../lib/messages';
import { EXPERIMENTAL } from '../lib/flags';
import { direction, t } from '../lib/i18n';

export default defineContentScript({
  matches: ['https://x.com/*'],
  runAt: 'document_start',
  main() {
    const receiver = new BridgeReceiver(location.origin, window);
    const cache = new ResponseCache();
    let backfill: BackfillRun | null = null;
    // Periodic Check (S8.2): the SW opened this tab to grab ONLY the first
    // Bookmarks page (no scroll). Armed via the `siraf/ready` reply; fires once.
    // `periodicFirstPage` buffers a page that races ahead of that reply.
    let periodicPending = false;
    let periodicReplied = false;
    let periodicFirstPage: RawCapture[] | null = null;

    window.addEventListener('message', (event) => {
      // EXPERIMENTAL only (ADR-0035): relay a harvested replay template to the SW.
      // Gated, so the store build dead-code-eliminates this block.
      if (EXPERIMENTAL && event.source === window && event.origin === location.origin) {
        const data = event.data as { source?: string; template?: unknown } | null;
        if (data?.source === 'siraf-x-replay' && data.template) {
          console.debug('[siraf] relaying replay template to SW');
          void chrome.runtime.sendMessage({ type: REPLAY.template, template: data.template }).catch(() => {});
        }
      }

      const payload = receiver.accept(event);
      if (!payload) return;

      // Every GraphQL request X makes is a model for the one Siraf issues: the
      // query-id rotates on every deploy, so the Article fetch reuses a live one
      // rather than pinning its own (ADR-0013).
      //
      // GATED ON ORIGIN, because this URL stops being something Siraf watches and
      // becomes something Siraf SENDS — with the reader's `ct0` and their cookies
      // attached. `operationFromUrl` matches on path shape alone, so a request to
      // `https://evil.example/i/api/graphql/abc/HomeTimeline` is teed like any
      // other timeline; accepting it as a template would aim the next article
      // fetch, CSRF token and all, at that origin. Same reasoning as the replay
      // path's trust gate — this one just had no gate.
      if (isXGraphqlUrl(payload.url)) templates.set(payload.op, payload.url);

      // Real-time path (always): keep the response + capture on CreateBookmark,
      // raw — the app parses it (ADR-0061).
      const result = interpretIntercept(payload, cache);
      if (result.cacheBody !== undefined) cache.add(result.cacheBody);
      if (result.capture) {
        void chrome.runtime.sendMessage({ type: CAPTURE_MESSAGE, bookmark: result.capture }).catch(() => {
          /* SW unavailable — quiet */
        });
        showToast(t('overlay.saved'));
      }

      // Backfill path: feed Bookmarks pages (and their rate-limit signals) in.
      if (backfill && payload.op === X_OPERATIONS.bookmarks) {
        backfill.feed(payload.status, payload.responseBody);
      }

      // Periodic Check path: the FIRST Bookmarks page X auto-loads is the whole
      // result (no scroll). It can arrive before the SW's `periodic` reply, so
      // buffer it until the handshake resolves; a non-2xx (signed-out / challenge)
      // yields [] — a harmless no-op given the desktop dedups.
      if (!backfill && payload.op === X_OPERATIONS.bookmarks && (periodicPending || !periodicReplied)) {
        const items =
          payload.status >= 200 && payload.status < 300 && result.cacheBody !== undefined
            ? [rawCapture('x.response', result.cacheBody, { op: X_OPERATIONS.bookmarks })]
            : [];
        if (periodicPending) reportPeriodicPage(items);
        else periodicFirstPage = items; // buffer until we learn if this is a periodic tab
        return;
      }

      /* THE BOOKMARKS TIMELINE, browsed by hand: every post on it is the
         reader's. Stored already (or by the next sync); what it is sent for is
         the app's answer — which saves still want an Article body or their
         thread (ADR-0053 follow-ups, decided app-side by ADR-0061). */
      if (!backfill && payload.op === X_OPERATIONS.bookmarks && result.cacheBody !== undefined) {
        const probe = rawCapture('x.response', result.cacheBody, { op: X_OPERATIONS.bookmarks, context: { store: false } });
        void chrome.runtime.sendMessage({ type: X_PROBE, item: probe }).catch(() => {});
      }
    });

    /** Send the periodic first page to the SW and disarm. */
    function reportPeriodicPage(items: RawCapture[]): void {
      periodicPending = false;
      void chrome.runtime.sendMessage({ type: PERIODIC.page, items }).catch(() => {});
    }

    // --- Article bodies (ADR-0053) -----------------------------------------
    //
    // The one place Siraf generates X traffic instead of watching it. It runs
    // HERE, in the x.com tab, rather than in the service worker: the request is
    // then the page's own — same origin, the browser's own session cookies, no
    // credential ever leaving the tab and no `cookies` permission (ADR-0035's
    // A+ set is unchanged).

    /* THE MOST RECENT GRAPHQL REQUEST SEEN, PER OPERATION, used as the model
       for ours. Keyed by operation because the query id in X's path belongs to
       the operation — one shared template meant a `TweetDetail` went out
       wearing the `Bookmarks` query id, at an endpoint X does not serve, and
       the thread silently never came back. */
    const templates = new Map<string, string>();
    /* X's own bearer, read from X's own bundle when something first needs it —
       never a constant in our source. Null until then, and null if it cannot be
       found, in which case nothing is fetched (see `x-bearer`). */
    let webBearer: string | null = null;

    const articles = createArticleQueue({
      template: (operation) => {
        const url = templates.get(operation);
        if (!url) return null;
        const headers = xAuthHeaders(document.cookie, webBearer);
        return headers ? { url, headers } : null;
      },
      fetchBatch: async (url) => {
        const response = await fetch(url, {
          headers: {
            ...(xAuthHeaders(document.cookie, webBearer) ?? {}),
            'content-type': 'application/json',
          },
          credentials: 'include',
        });
        // Never throw out of the queue on a body that isn't JSON — the status is
        // what account-safety classification actually reads.
        const body = await response.json().catch(() => ({}));
        return { status: response.status, body };
      },
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      // Yield to anything the reader cares about: never while a Batch Backfill is
      // driving this tab, and never while the tab is in the background.
      canRun: () => backfill === null && document.visibilityState === 'visible',
      // An Article batch comes back raw; the app reads the bodies onto the saves.
      onArticles: (body) => {
        const item = rawCapture('x.response', body, { op: X_OPERATIONS.tweetResultsByRestIds });
        void chrome.runtime.sendMessage({ type: ARTICLE.batch, items: [item] }).catch(() => {});
      },
      /* A conversation comes back raw too. Only this side remembers which saves
         asked for it and under whose handle; the app finds the author's chain
         in it (`parseThread`) and fills those saves in. */
      onConversation: (conversationId, body) => {
        const waiting = threadWaiting.get(conversationId);
        if (!waiting) return true;
        // Not a response at all: release the id so a later drain may ask again.
        if (!body || typeof body !== 'object') return false;
        threadWaiting.delete(conversationId);
        const item = rawCapture('x.thread', body, {
          op: X_OPERATIONS.tweetDetail,
          context: { conversationId, handle: waiting.handle, saved: waiting.saved },
        });
        void chrome.runtime.sendMessage({ type: ARTICLE.batch, items: [item] }).catch(() => {});
        return true;
      },
    });

    /* The saves each conversation is being fetched FOR, and whose chain — the
       app named them in its follow-ups; the response only carries the
       conversation. */
    const threadWaiting = new Map<string, { handle: string; saved: string[] }>();

    /* WHAT THE APP ASKED FOR (ADR-0061): having parsed a capture, it names the
       Article bodies and conversations worth fetching. Fetched here, in the
       reader's own tab and session, paced, then sent back raw. */
    chrome.runtime.onMessage.addListener((message) => {
      if (!isFollowUps(message)) return false;
      if (message.articles.length > 0) articles.enqueue(message.articles);
      const fresh: string[] = [];
      for (const thread of message.threads) {
        const known = threadWaiting.get(thread.conversationId);
        if (known) {
          for (const id of thread.saved) if (!known.saved.includes(id)) known.saved.push(id);
          continue;
        }
        threadWaiting.set(thread.conversationId, { handle: thread.handle, saved: [...thread.saved] });
        fresh.push(thread.conversationId);
      }
      if (fresh.length > 0) articles.enqueue(fresh, 'thread');
      if (message.articles.length > 0 || fresh.length > 0) resumeQueue();
      return false;
    });

    /** Drain whatever is waiting. Safe to call at any time — the queue is
     *  single-flight, and a drain with nothing to do returns immediately. */
    function resumeQueue(): void {
      /* THE BEARER FIRST, always through here. X's GraphQL refuses a request
         without one, and it is read from X's own bundle at runtime rather than
         baked into our source — the constant that used to be here had been
         truncated at the `=` and signed every request into a 401, which the
         queue read as a signed-out account and stopped for the session. One
         read per page; after that this resolves from cache. */
      void readWebBearer()
        .then((bearer) => {
          webBearer = bearer;
          if (!bearer) {
            console.debug('[siraf] no web bearer on this page — not fetching');
            return;
          }
          return articles.drain();
        })
        .catch((error) => console.debug('[siraf] fetch drain:', error));
    }

    /* PICK THE QUEUE BACK UP when the gate that closed it re-opens.
       `drain` returns the moment `canRun()` is false and the ids keep their
       place — but only a NEW intercept called it, and coming back to an
       already-rendered SPA fires no request. Work parked by a hidden tab (or by
       a Batch Backfill holding the tab) would sit there for the life of the tab.
       Both gates are observable, so watch them rather than hope. */
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') resumeQueue();
    });

    // SW control messages (begin/abort the backfill on this tab).
    chrome.runtime.onMessage.addListener((message) => {
      if (isBackfillBegin(message) && !backfill) {
        backfill = startBackfill(message.target, () => {
          backfill = null;
          resumeQueue(); // the other gate just re-opened
        });
      } else if (isBackfillAbort(message)) {
        backfill?.cancel();
      }
      return false;
    });

    // Announce readiness. The SW's reply DESIGNATES this tab — one role, never
    // two, so it is read as a tagged union rather than three optional flags.
    void chrome.runtime
      .sendMessage({ type: READY })
      .then((reply: unknown) => {
        if (isReadyReply(reply)) {
          if (reply.role === 'backfill' && !backfill) {
            backfill = startBackfill(reply.target, () => {
              backfill = null;
              resumeQueue(); // the other gate just re-opened
            });
          } else if (reply.role === 'periodic') {
            // Consume a page that already arrived, else wait for the first one.
            if (periodicFirstPage !== null) reportPeriodicPage(periodicFirstPage);
            else periodicPending = true;
          }
        }
        periodicReplied = true;
        periodicFirstPage = null; // race window closed — stop buffering
      })
      .catch(() => {
        /* no SW / not a designated tab */
      });
  },
});

interface BackfillRun {
  feed(status: number, responseBody: string | null): void;
  cancel(): void;
}

/** Drive the pure backfill reducer with scrolling, ticks, an overlay, and SW emits. */
function startBackfill(target: BackfillTarget, onEnd: () => void): BackfillRun {
  let state = initBackfillState(target);
  const overlay = createOverlay(() => dispatch({ type: 'cancel' }));
  let scrollTimer: ReturnType<typeof setTimeout> | undefined;
  let scrollPaused = false;
  let lastTickAt = Date.now();

  const tickTimer = setInterval(() => {
    const now = Date.now();
    const elapsedMs = now - lastTickAt;
    lastTickAt = now;
    dispatch({ type: 'tick', elapsedMs });
  }, 1_000);

  // X's bookmarks list lazy-loads more only when the bottom sentinel actually
  // enters view, and `document.body.scrollHeight` under-measures the real scroller
  // — so a single jump per page stalled (it advanced only when scrolled by hand).
  // Run a CONTINUOUS scroll heartbeat to the true scroll height while running.
  function scrollToBottom(): void {
    const target = Math.max(
      document.documentElement.scrollHeight,
      document.body.scrollHeight,
    );
    window.scrollTo({ top: target, behavior: 'smooth' });
  }

  function scheduleScroll(): void {
    if (scrollTimer !== undefined) clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      if (state.status === 'done') return;
      if (!scrollPaused) scrollToBottom();
      scheduleScroll(); // keep nudging — like a human who keeps scrolling
    }, scrollDelayMs());
  }

  function finish(reason: StopReason): void {
    if (scrollTimer !== undefined) clearTimeout(scrollTimer);
    clearInterval(tickTimer);
    overlay.finish(reason, state.imported);
    void chrome.runtime
      .sendMessage({ type: BACKFILL.done, reason, imported: state.imported })
      .catch(() => {});
    onEnd();
  }

  function dispatch(event: BackfillEvent): void {
    if (state.status === 'done') return;
    const result = backfillStep(state, event);
    state = result.state;

    if (result.emit.length > 0) {
      void chrome.runtime.sendMessage({ type: BACKFILL.batch, items: result.emit }).catch(() => {});
    }
    void chrome.runtime
      .sendMessage({ type: BACKFILL.progress, imported: state.imported, scanned: state.scanned })
      .catch(() => {});
    overlay.update(state.imported, state.scanned);

    switch (result.action.type) {
      case 'scroll':
        scrollPaused = false; // resume the heartbeat (it self-perpetuates)
        break;
      case 'pause':
        scrollPaused = true;
        overlay.note(
          t('overlay.rateLimited', { minutes: Math.ceil(result.action.backoffMs / 60_000) }),
        );
        break;
      case 'wait':
        break;
      case 'stop':
        finish(result.action.reason);
        break;
    }
  }

  // Kick off the first scroll.
  scheduleScroll();

  return {
    feed(status, responseBody) {
      dispatch({ type: 'response', op: X_OPERATIONS.bookmarks, status, body: parseJson(responseBody) });
    },
    cancel() {
      dispatch({ type: 'cancel' });
    },
  };
}

function parseJson(text: string | null): unknown {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

// --- in-page overlay --------------------------------------------------------

interface Overlay {
  update(imported: number, scanned: number): void;
  note(text: string): void;
  finish(reason: StopReason, imported: number): void;
}

function createOverlay(onCancel: () => void): Overlay {
  const box = document.createElement('div');
  /* The panel is OURS, sitting on someone else's page, so it carries its own
     direction rather than inheriting x.com's (ADR-0010). */
  box.dir = direction();
  Object.assign(box.style, {
    position: 'fixed',
    top: '16px',
    right: '16px',
    zIndex: '2147483647',
    background: '#15181c',
    color: '#fff',
    padding: '12px 14px',
    borderRadius: '12px',
    font: '500 13px/1.4 system-ui, -apple-system, sans-serif',
    boxShadow: '0 8px 24px rgba(0,0,0,.4)',
    minWidth: '200px',
  });

  const counts = document.createElement('div');
  counts.textContent = t('overlay.importing', { imported: 0, scanned: 0 });
  const noteEl = document.createElement('div');
  Object.assign(noteEl.style, { opacity: '0.7', fontSize: '12px', marginTop: '4px' });
  const cancel = document.createElement('button');
  cancel.textContent = t('overlay.cancel');
  Object.assign(cancel.style, {
    marginTop: '8px',
    background: '#2b2f36',
    color: '#fff',
    border: '0',
    borderRadius: '8px',
    padding: '6px 10px',
    cursor: 'pointer',
    font: 'inherit',
  });
  cancel.addEventListener('click', onCancel);

  box.append(counts, noteEl, cancel);
  document.body?.appendChild(box);

  return {
    update(imported, scanned) {
      counts.textContent = t('overlay.importing', { imported, scanned });
    },
    note(text) {
      noteEl.textContent = text;
    },
    finish(reason, imported) {
      cancel.remove();
      noteEl.remove();
      counts.textContent =
        reason === 'canceled'
          ? t('overlay.canceled', { imported })
          : reason === 'signed_out'
            ? t('overlay.signedOut')
            : reason === 'challenge'
              ? t('overlay.challenge')
              : t('overlay.done', { imported });
      setTimeout(() => box.remove(), 4_000);
    },
  };
}

function showToast(text: string): void {
  const el = document.createElement('div');
  el.dir = direction();
  el.textContent = text;
  el.setAttribute('role', 'status');
  Object.assign(el.style, {
    position: 'fixed',
    bottom: '24px',
    left: '50%',
    transform: 'translateX(-50%) translateY(8px)',
    zIndex: '2147483647',
    background: '#15181c',
    color: '#fff',
    padding: '10px 16px',
    borderRadius: '9999px',
    font: '500 13px/1.2 system-ui, -apple-system, sans-serif',
    boxShadow: '0 6px 20px rgba(0,0,0,.35)',
    opacity: '0',
    transition: 'opacity .2s ease, transform .2s ease',
    pointerEvents: 'none',
  });
  document.body?.appendChild(el);
  requestAnimationFrame(() => {
    el.style.opacity = '1';
    el.style.transform = 'translateX(-50%) translateY(0)';
  });
  setTimeout(() => {
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 250);
  }, 2200);
}
