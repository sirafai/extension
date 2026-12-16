// Delivery — the deep module that owns getting CaptureItems to the desktop over the
// native-messaging port (ADR-0026 / ADR-0035).
//
// It hides the whole port state machine that used to sit inline in the background
// service worker: lazy connect → hello → drain, per-item ack correlation against the
// durable Offline Queue, idle-close, and a throwaway-port liveness probe. Two send
// paths behind one interface:
//   - deliverDurable(items): enqueue → drain, ack-tracked — for Real-time Capture,
//     which must survive a closed app (nothing drains until a hello_ack).
//   - deliverDirect(items): straight to the port, no queue — for Batch Backfill /
//     Active Replay, which are gated on the app being open and would otherwise
//     overflow the bounded queue and silently drop the very items being imported.
//
// Chrome-free ON PURPOSE: the port is injected as a `DeliveryPort` (the background
// adapts `chrome.runtime.connectNative`), and the clock/timeouts are injectable, so
// the ordering invariants — hello before drain, one in-flight chunk, ack-then-remove,
// re-drain on reconnect — are unit-tested with a fake port, no MV3 runtime.

import { pairCode } from '@siraf/contracts';
import type { FollowUps, IngestStatus, Pairing } from '@siraf/contracts';
import { RAW_CAPTURE_VERSION } from '@siraf/contracts';

import type { CaptureItem } from './raw-capture';

import { helloMessage, ingestMessage } from './native-messages';
import type { Identity } from './native-messages';
import { OfflineQueue } from './offline-queue';
import type { QueueStore } from './offline-queue';

/** The minimal native port Delivery drives — `chrome.runtime.Port` satisfies it. */
export interface DeliveryPort {
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: { addListener(cb: (message: unknown) => void): void };
  onDisconnect: { addListener(cb: () => void): void };
}

/** Last known desktop liveness + protocol version, with the time it was observed. */
export interface ConnectionStatus {
  open: boolean;
  protocolVersion?: number;
  /**
   * Whether Siraf lets this install save (the connect consent, ADR-0060). The
   * last answer heard, kept across a closed app. Absent until a desktop has
   * answered a hello; a desktop that does not ask answers nothing, which means
   * `approved`.
   */
  pairing?: Pairing;
  /** This install's short code (`pairCode(installId)`), for the popup to show
   *  beside "waiting for Siraf". Computed here, from our own id. */
  pairCode?: string;
  /** The open library's name, as Siraf told an allowed install (popup v2). */
  library?: string;
  /** ms epoch the status was last confirmed by a port event or a probe. */
  at: number;
}

/**
 * What a direct send actually achieved.
 *
 * `deliverDirect` used to return `void` and drop silently when the port was
 * gone, which let callers report a count they had only *handed over* — a Batch
 * Import whose port died between `probe()` and the post said "Imported N" for
 * items that reached nobody. The count now comes from the send.
 */
export interface DirectResult {
  /** Items handed to a live port. 0 when the port could not be opened. */
  sent: number;
  /** False when nothing could be sent (no port, or the post threw mid-way). */
  ok: boolean;
}

export interface DeliveryOptions {
  store: QueueStore;
  /**
   * The native host to reach, or several in order of preference. With several,
   * the first that answers a hello wins: a probe tries them in order, and a port
   * that dies before its hello_ack moves on to the next one. That is how one
   * sideloaded extension reaches the installed app (`com.siraf.host`) and, when
   * it is closed, a dev instance (`com.siraf.host.dev`) — ADR-0034, amended
   * 2026-12-10.
   */
  hostName: string | readonly string[];
  /** Open a native port to `host`. May throw (no host / disconnected) → treated as down. */
  connect: (host: string) => DeliveryPort;
  /** Items per ingest message; the default stays well under the 1 MB native cap. */
  sendChunk?: number;
  /** Idle time before the port is closed to release the relay process. */
  idleCloseMs?: number;
  /** How long a `probe()` waits for a hello_ack before reporting closed. */
  probeTimeoutMs?: number;
  /** Bounded Offline Queue capacity (drop-oldest past it). */
  queueCapacity?: number;
  now?: () => number;
  /** Called when an enqueue dropped the oldest capture(s) — never silent. */
  onOverflow?: (droppedTotal: number) => void;
  /** Called whenever liveness changes (hello_ack, disconnect, probe) — for the popup. */
  onStatus?: (status: ConnectionStatus) => void;
  /**
   * Who this install is, for the connect consent (ADR-0060). Loaded once; until
   * it answers no port opens, so no hello ever goes out without the id. Omit it
   * and hellos carry no id (the pre-consent protocol).
   */
  identity?: () => Promise<Identity>;
  /** Queued captures the desktop acknowledged, with what it did with each —
   *  the popup's "Saved". Durable path only; a direct send reports its count. */
  onDelivered?: (items: Array<{ bookmark: CaptureItem; status: IngestStatus | undefined }>) => void;
  /** What the app asked to be fetched next, from any ingest ack (ADR-0061). */
  onFollowUps?: (followUps: FollowUps) => void;
  /** Largest serialized size of one ingest message's items. Raw captures are
   *  whole responses, so a batch is cut by size as well as by count. */
  maxBatchBytes?: number;
  /** How long a port waiting on the owner's answer stays open to hear it. */
  pendingHoldMs?: number;
}

export class Delivery {
  readonly #queue: OfflineQueue;
  readonly #hosts: readonly string[];
  #hostIndex = 0; // the host the next port opens to
  #misses = 0; // ports in a row that died before a hello_ack
  readonly #connect: (host: string) => DeliveryPort;
  readonly #sendChunk: number;
  readonly #idleCloseMs: number;
  readonly #probeTimeoutMs: number;
  readonly #now: () => number;
  readonly #onOverflow?: (droppedTotal: number) => void;
  readonly #onStatus?: (status: ConnectionStatus) => void;
  readonly #onDelivered?: DeliveryOptions['onDelivered'];
  readonly #onFollowUps?: DeliveryOptions['onFollowUps'];
  readonly #maxBatchBytes: number;
  /** The app answered with a protocol older than raw captures: it would read
   *  them as invalid and drop them, so nothing is sent until it is updated. */
  #appTooOld = false;
  readonly #loadIdentity?: () => Promise<Identity>;
  readonly #pendingHoldMs: number;
  #identity: Identity | null = null;
  #identityLoad: Promise<void> | null = null;
  /** The last pairing answer heard; `undefined` until a desktop answered one. */
  #pairing: Pairing | undefined;
  #library: string | undefined;
  /** Requests waiting for their reply, by requestId (popup v2: files, media). */
  readonly #pending = new Map<number, { type: string; resolve: (reply: unknown) => void }>();
  /** Requests waiting for an allowed hello before they can be sent. */
  #readyWaiters: Array<(ok: boolean) => void> = [];

  #port: DeliveryPort | null = null;
  #connected = false; // hello_ack received on the current port
  #requestId = 0;
  #inflight: { requestId: number; ids: number[]; bookmarks: CaptureItem[] } | null = null;
  #draining = false; // synchronous re-entrancy guard for drainNext
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  #lastStatus: ConnectionStatus = { open: false, at: 0 };

  constructor(opts: DeliveryOptions) {
    this.#queue = new OfflineQueue(opts.store, opts.queueCapacity);
    this.#hosts = typeof opts.hostName === 'string' ? [opts.hostName] : opts.hostName;
    this.#connect = opts.connect;
    this.#sendChunk = opts.sendChunk ?? 50;
    this.#idleCloseMs = opts.idleCloseMs ?? 5_000;
    this.#probeTimeoutMs = opts.probeTimeoutMs ?? 2_000;
    this.#now = opts.now ?? Date.now;
    this.#onOverflow = opts.onOverflow;
    this.#onStatus = opts.onStatus;
    this.#onDelivered = opts.onDelivered;
    this.#onFollowUps = opts.onFollowUps;
    this.#maxBatchBytes = opts.maxBatchBytes ?? 8 * 1024 * 1024;
    this.#loadIdentity = opts.identity;
    this.#pendingHoldMs = opts.pendingHoldMs ?? 10 * 60_000;
    void this.#ready();
  }

  /** Resolve once the identity is known (at once when there is none to load). */
  #ready(): Promise<void> {
    if (!this.#loadIdentity || this.#identity) return Promise.resolve();
    this.#identityLoad ??= this.#loadIdentity().then(
      (id) => {
        this.#identity = id;
      },
      (error: unknown) => {
        console.warn('[siraf] install id unavailable; will retry:', error);
        this.#identityLoad = null;
      },
    );
    return this.#identityLoad;
  }

  /** Not yet allowed by the owner: nothing may be sent that would be refused. */
  #refused(): boolean {
    return this.#pairing === 'pending' || this.#pairing === 'denied';
  }

  // --- public interface ------------------------------------------------------

  /** Persist captures (survive a closed app), surface overflow, then open + drain. */
  async deliverDurable(items: CaptureItem[]): Promise<void> {
    await this.#ready();
    for (const bookmark of items) {
      try {
        const result = await this.#queue.enqueue(bookmark);
        if (result.overflowed) this.#onOverflow?.(result.droppedTotal);
      } catch (error) {
        // A storage failure must not silently drop the capture without a trace.
        console.warn('[siraf] enqueue failed (storage?):', error);
      }
    }
    this.flush();
  }

  /**
   * Send items straight to the desktop, bypassing the durable queue
   * (Backfill / Replay / Batch Import).
   *
   * Reports what was actually handed to a live port, so a caller never reports
   * a count it merely *attempted*. A partial send is reported honestly: chunks
   * posted before a mid-way failure count as sent, the rest do not.
   */
  deliverDirect(items: CaptureItem[]): DirectResult {
    if (items.length === 0) return { sent: 0, ok: true };
    // A direct send has no queue behind it: one the desktop would refuse is lost.
    if (this.#refused() || this.#appTooOld) return { sent: 0, ok: false };
    const port = this.#ensurePort();
    if (!port) return { sent: 0, ok: false };
    let sent = 0;
    try {
      for (let i = 0; i < items.length; ) {
        const chunk = this.#fit(items.slice(i, i + this.#sendChunk));
        i += chunk.length;
        this.#requestId += 1;
        port.postMessage(ingestMessage(this.#requestId, chunk));
        sent += chunk.length;
      }
      this.#scheduleIdleClose();
      return { sent, ok: true };
    } catch (error) {
      console.warn('[siraf] direct post failed:', error);
      this.#teardown();
      return { sent, ok: false };
    }
  }

  /** Open the port (→ hello → drain) without enqueuing anything; flush any backlog. */
  flush(): void {
    if (this.#loadIdentity && !this.#identity) {
      void this.#ready().then(() => {
        if (this.#identity) this.flush();
      });
      return;
    }
    this.#ensurePort();
    if (this.#connected) void this.#drainNext();
  }

  /**
   * Open throwaway ports and report liveness + the desktop's protocol version.
   * Hosts are tried in order of preference; the first that answers becomes the
   * one every later port opens to.
   */
  async probe(): Promise<ConnectionStatus> {
    await this.#ready();
    if (this.#loadIdentity && !this.#identity) return this.#record(false);
    for (let i = 0; i < this.#hosts.length; i += 1) {
      const answer = await this.#probeOne(this.#hosts[i]!);
      if (answer.open) {
        if (i !== this.#hostIndex) {
          this.#closePort(); // a port open to the other host must not carry on
          this.#hostIndex = i;
        }
        this.#misses = 0;
        const was = this.#pairing;
        this.#pairing = answer.pairing;
        const status = this.#record(true, answer.protocolVersion);
        // Allowed since we last asked (the owner answered while no port was
        // open): what waited in the queue can go now.
        if ((was === 'pending' || was === 'denied') && answer.pairing === 'approved') this.flush();
        return status;
      }
    }
    return this.#record(false);
  }

  #probeOne(host: string): Promise<{ open: boolean; protocolVersion?: number; pairing?: Pairing }> {
    this.#library = undefined;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (open: boolean, protocolVersion?: number, pairing?: Pairing): void => {
        if (settled) return;
        settled = true;
        resolve({ open, protocolVersion, pairing: open ? (pairing ?? 'approved') : undefined });
      };
      let probe: DeliveryPort;
      try {
        probe = this.#connect(host);
      } catch {
        finish(false);
        return;
      }
      const timer = setTimeout(() => {
        try {
          probe.disconnect();
        } catch {
          /* ignore */
        }
        finish(false);
      }, this.#probeTimeoutMs);
      probe.onMessage.addListener((message) => {
        const m = message as { type?: string; protocolVersion?: number; pairing?: Pairing; library?: string } | null;
        if (m?.type === 'hello_ack') {
          clearTimeout(timer);
          this.#library = m.library;
          try {
            probe.disconnect();
          } catch {
            /* ignore */
          }
          finish(true, m.protocolVersion, m.pairing);
        }
      });
      probe.onDisconnect.addListener(() => {
        clearTimeout(timer);
        finish(false);
      });
      try {
        probe.postMessage(helloMessage(this.#identity ?? undefined));
      } catch {
        clearTimeout(timer);
        finish(false);
      }
    });
  }

  /** Captures waiting in the durable Offline Queue. */
  queued(): Promise<number> {
    return this.#queue.size();
  }

  /** The last observed liveness, cached (for the popup's status without a re-probe). */
  lastStatus(): ConnectionStatus {
    return this.#lastStatus;
  }

  // --- port lifecycle (internal) ---------------------------------------------

  /** The last pairing answer heard (see `ConnectionStatus.pairing`). */
  pairing(): Pairing | undefined {
    return this.#pairing;
  }

  #record(open: boolean, protocolVersion?: number): ConnectionStatus {
    this.#lastStatus = {
      open,
      protocolVersion,
      pairing: this.#pairing,
      pairCode: this.#identity ? pairCode(this.#identity.installId) : undefined,
      library: open ? this.#library : undefined,
      at: this.#now(),
    };
    this.#onStatus?.(this.#lastStatus);
    return this.#lastStatus;
  }

  /**
   * Send one message that expects one reply (popup v2: a file to save, the
   * media question) and wait for it. Direct, not queued: a screenshot is not
   * kept in `chrome.storage` for a closed app, the popup says "open Siraf". Never
   * sent to an install the owner has not allowed.
   */
  async request<T>(
    build: (requestId: number) => object,
    replyType: string,
    timeoutMs = 30_000,
  ): Promise<T | { error: 'closed' | 'not_paired' | 'timeout' | string }> {
    await this.#ready();
    if (this.#refused()) return { error: 'not_paired' };
    const port = this.#ensurePort();
    if (!port) return { error: 'closed' };
    if (!this.#connected) {
      const ok = await new Promise<boolean>((resolve) => {
        this.#readyWaiters.push(resolve);
        setTimeout(() => resolve(false), this.#probeTimeoutMs * 2);
      });
      if (!ok) return { error: this.#refused() ? 'not_paired' : 'closed' };
    }
    const active = this.#port;
    if (!active) return { error: 'closed' };
    this.#requestId += 1;
    const requestId = this.#requestId;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#pending.delete(requestId);
        resolve({ error: 'timeout' });
      }, timeoutMs);
      this.#pending.set(requestId, {
        type: replyType,
        resolve: (reply) => {
          clearTimeout(timer);
          resolve(reply as T);
        },
      });
      try {
        active.postMessage(build(requestId));
        this.#scheduleIdleClose();
      } catch {
        this.#pending.delete(requestId);
        clearTimeout(timer);
        this.#teardown();
        resolve({ error: 'closed' });
      }
    });
  }

  /** The longest prefix of `items` whose JSON fits one message (never empty). */
  #fit(items: CaptureItem[]): CaptureItem[] {
    let bytes = 0;
    for (let i = 0; i < items.length; i += 1) {
      bytes += JSON.stringify(items[i]).length;
      if (bytes > this.#maxBatchBytes && i > 0) return items.slice(0, i);
    }
    return items;
  }

  #settleWaiters(ok: boolean): void {
    const waiters = this.#readyWaiters;
    this.#readyWaiters = [];
    for (const wake of waiters) wake(ok);
  }

  #teardown(): void {
    for (const [, waiting] of this.#pending) waiting.resolve({ error: 'closed' });
    this.#pending.clear();
    this.#settleWaiters(false);
    // Clear the idle timer too — a timer armed for THIS (dying) port must not later
    // disconnect a freshly reopened one.
    if (this.#idleTimer !== undefined) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = undefined;
    }
    this.#port = null;
    this.#connected = false;
    this.#inflight = null;
  }

  #closePort(): void {
    if (this.#port) {
      try {
        this.#port.disconnect();
      } catch {
        /* already gone */
      }
    }
    this.#teardown();
  }

  #scheduleIdleClose(): void {
    if (this.#idleTimer !== undefined) clearTimeout(this.#idleTimer);
    this.#idleTimer = setTimeout(() => {
      // A reply still owed (a big file being stored) keeps the port.
      if (this.#pending.size > 0) this.#scheduleIdleClose();
      else this.#closePort();
    }, this.#idleCloseMs);
  }

  /** Waiting on the owner: hold the port open (it keeps the worker alive too)
   *  so the answer arrives as a push, but not forever. */
  #holdForAnswer(): void {
    if (this.#idleTimer !== undefined) clearTimeout(this.#idleTimer);
    this.#idleTimer = setTimeout(() => this.#closePort(), this.#pendingHoldMs);
  }

  #setPairing(pairing: Pairing, protocolVersion = this.#lastStatus.protocolVersion): void {
    this.#pairing = pairing;
    this.#record(true, protocolVersion);
    this.#settleWaiters(pairing === 'approved');
    if (pairing === 'approved') {
      this.#scheduleIdleClose();
      void this.#drainNext();
    } else if (pairing === 'pending') {
      this.#holdForAnswer();
    } else {
      this.#closePort(); // "Don't allow", or revoked: nothing to wait for
    }
  }

  #onPortMessage(message: unknown): void {
    const m = message as {
      type?: string;
      protocolVersion?: number;
      requestId?: number;
      pairing?: Pairing;
      code?: string;
      results?: Array<{ index: number; status: IngestStatus }>;
      library?: string;
    } | null;
    // A reply someone is waiting for (popup v2), or the refusal of one.
    if (typeof m?.requestId === 'number' && this.#pending.has(m.requestId)) {
      const waiting = this.#pending.get(m.requestId)!;
      if (m.type === waiting.type || m.type === 'error') {
        this.#pending.delete(m.requestId);
        waiting.resolve(m.type === 'error' ? { error: m.code ?? 'error' } : m);
        if (m.type === 'error' && m.code === 'not_paired' && this.#pairing !== 'denied') this.#setPairing('pending');
        return;
      }
    }
    // Follow-ups ride any ingest ack, queued or direct (ADR-0061).
    if (m?.type === 'ingest_ack' && (m as { followUps?: FollowUps }).followUps) {
      this.#onFollowUps?.((m as { followUps: FollowUps }).followUps);
    }
    if (m?.type === 'hello_ack') {
      this.#library = m.library;
      this.#appTooOld = typeof m.protocolVersion === 'number' && m.protocolVersion < RAW_CAPTURE_VERSION;
      this.#connected = true;
      this.#misses = 0;
      // A desktop that does not ask for consent says nothing: allowed.
      this.#setPairing(m.pairing ?? 'approved', m.protocolVersion);
      return;
    }
    if (m?.type === 'pairing' && this.#connected && m.pairing) {
      this.#setPairing(m.pairing);
      return;
    }
    if (m?.type === 'error' && m.code === 'not_paired') {
      // Refused, not lost: the batch was only peeked, so it stays queued.
      if (this.#inflight && m.requestId === this.#inflight.requestId) this.#inflight = null;
      if (this.#pairing !== 'denied') this.#setPairing('pending');
      return;
    }
    if (m?.type === 'ingest_ack' && this.#inflight && m.requestId === this.#inflight.requestId) {
      const acked = this.#inflight.ids;
      const bookmarks = this.#inflight.bookmarks;
      this.#inflight = null;
      if (this.#onDelivered) {
        const byIndex = new Map((m.results ?? []).map((r) => [r.index, r.status]));
        this.#onDelivered(bookmarks.map((bookmark, index) => ({ bookmark, status: byIndex.get(index) })));
      }
      void this.#queue.ack(acked).then(
        () => this.#drainNext(),
        // A storage failure leaves the (peeked, un-removed) items queued; log and let
        // the next flush retry rather than wedge on an unhandled rejection.
        (error) => console.warn('[siraf] queue.ack failed; will retry on next flush:', error),
      );
    }
  }

  #ensurePort(): DeliveryPort | null {
    if (this.#port) return this.#port;
    // No hello without the id once there is one to send (see `identity`).
    if (this.#loadIdentity && !this.#identity) return null;
    let opened: DeliveryPort;
    try {
      opened = this.#connect(this.#hosts[this.#hostIndex]!);
    } catch (error) {
      console.warn('[siraf] connect threw:', error);
      this.#record(false);
      return null;
    }
    this.#port = opened;
    this.#connected = false;
    opened.onMessage.addListener((message) => this.#onPortMessage(message));
    opened.onDisconnect.addListener(() => {
      if (this.#port === opened) {
        const answered = this.#connected;
        this.#record(false);
        this.#teardown(); // un-acked inflight stays queued → re-sent next reconnect
        if (!answered) this.#tryNextHost();
      }
    });
    // Send hello immediately so a hello_ack confirms liveness and kicks the drain.
    try {
      opened.postMessage(helloMessage(this.#identity ?? undefined));
    } catch {
      this.#teardown();
      return null;
    }
    return opened;
  }

  /**
   * A port died before its hello_ack: that host is not installed, does not
   * trust this extension, or its app is closed. Move on to the next host and
   * reopen, so a durable capture reaches whichever app IS open. One round
   * through the list, then back to the first for next time — never a loop.
   */
  #tryNextHost(): void {
    if (this.#hosts.length < 2) return;
    this.#misses += 1;
    if (this.#misses >= this.#hosts.length) {
      this.#misses = 0;
      this.#hostIndex = 0;
      return;
    }
    this.#hostIndex = (this.#hostIndex + 1) % this.#hosts.length;
    this.flush();
  }

  /** Send the oldest chunk if connected and nothing is already in flight. */
  async #drainNext(): Promise<void> {
    // `#draining` is the SYNCHRONOUS guard: `peek` is async, so without it two
    // concurrent drains could both pass `!#inflight` before either sets it,
    // double-send the same chunk, and lose the first ack (stuck queue).
    if (!this.#connected || this.#inflight || this.#draining || this.#refused() || this.#appTooOld) return;
    this.#draining = true;
    try {
      const peeked = await this.#queue.peek(this.#sendChunk);
      const fitted = this.#fit(peeked.map((c) => c.bookmark));
      const chunk = peeked.slice(0, fitted.length);
      if (chunk.length === 0) return;
      const active = this.#ensurePort();
      if (!active || !this.#connected) return;
      this.#requestId += 1;
      this.#inflight = {
        requestId: this.#requestId,
        ids: chunk.map((c) => c.id),
        bookmarks: chunk.map((c) => c.bookmark),
      };
      active.postMessage(ingestMessage(this.#requestId, chunk.map((c) => c.bookmark)));
      this.#scheduleIdleClose();
    } catch (error) {
      // Port died between the connected check and this post — leave items queued.
      console.warn('[siraf] drain post failed; will retry:', error);
      this.#inflight = null;
      this.#teardown();
    } finally {
      this.#draining = false;
    }
  }
}
