import { test, expect, describe } from 'bun:test';
import { Delivery } from '../lib/delivery';
import type { DeliveryPort, ConnectionStatus, DeliveryOptions } from '../lib/delivery';
import { helloMessage, ingestMessage } from '../lib/native-messages';
import type { QueueStore } from '../lib/offline-queue';
import type { RawBookmark } from '@siraf/contracts';

const bm = (id: string): RawBookmark => ({ platform: 'x', sourceId: id });
const tick = () => new Promise((r) => setTimeout(r, 0));

function memStore(): QueueStore {
  const map = new Map<string, unknown>();
  return {
    get: async <T>(key: string) => map.get(key) as T | undefined,
    set: async (key: string, value: unknown) => {
      map.set(key, value);
    },
  };
}

/** A fake native port: records posts and lets the test drive the message stream. */
class FakePort implements DeliveryPort {
  posted: unknown[] = [];
  disconnected = false;
  #msg: Array<(m: unknown) => void> = [];
  #disc: Array<() => void> = [];
  postMessage(message: unknown): void {
    if (this.disconnected) throw new Error('port closed');
    this.posted.push(message);
  }
  disconnect(): void {
    this.disconnected = true;
  }
  onMessage = {
    addListener: (cb: (m: unknown) => void) => {
      this.#msg.push(cb);
    },
  };
  onDisconnect = {
    addListener: (cb: () => void) => {
      this.#disc.push(cb);
    },
  };
  // --- test drivers ---
  helloAck(protocolVersion = 5): void {
    for (const cb of [...this.#msg]) cb({ type: 'hello_ack', protocolVersion });
  }
  ingestAck(requestId: number, results?: Array<{ index: number; status: string }>): void {
    for (const cb of [...this.#msg]) cb({ type: 'ingest_ack', requestId, results });
  }
  send(message: unknown): void {
    for (const cb of [...this.#msg]) cb(message);
  }
  fireDisconnect(): void {
    this.disconnected = true;
    for (const cb of [...this.#disc]) cb();
  }
  ingests(): Array<{ type: string; requestId: number; items: unknown[] }> {
    return this.posted.filter(
      (m): m is { type: 'ingest'; requestId: number; items: unknown[] } =>
        (m as { type?: string }).type === 'ingest',
    );
  }
}

function setup(opts: Partial<DeliveryOptions> = {}) {
  const ports: FakePort[] = [];
  const overflow: number[] = [];
  const statuses: ConnectionStatus[] = [];
  const delivery = new Delivery({
    store: memStore(),
    hostName: 'test.host',
    connect: () => {
      const p = new FakePort();
      ports.push(p);
      return p;
    },
    idleCloseMs: 10_000, // large so it never fires mid-test unless overridden
    probeTimeoutMs: 20,
    now: () => 1000,
    onOverflow: (n) => overflow.push(n),
    onStatus: (s) => statuses.push(s),
    ...opts,
  });
  return { delivery, ports, overflow, statuses };
}

describe('Delivery — durable path (Real-time Capture)', () => {
  test('opens with a hello, then drains a chunk once hello_ack confirms liveness', async () => {
    const { delivery, ports } = setup();
    await delivery.deliverDurable([bm('a')]);
    const port = ports[0]!;
    expect(port.posted[0]).toEqual(helloMessage()); // hello sent on connect
    expect(port.ingests()).toHaveLength(0); // nothing drained before the ack

    port.helloAck();
    await tick();
    await tick();
    expect(port.ingests()).toEqual([ingestMessage(1, [bm('a')])]);
  });

  test('ingest_ack removes the acked items from the queue', async () => {
    const { delivery, ports } = setup();
    await delivery.deliverDurable([bm('a')]);
    const port = ports[0]!;
    port.helloAck();
    await tick();
    await tick();
    expect(await delivery.queued()).toBe(1); // sent, not yet acked

    port.ingestAck(1);
    await tick();
    await tick();
    expect(await delivery.queued()).toBe(0);
  });

  test('a capture made while the app is closed stays queued (nothing drains without a hello_ack)', async () => {
    const { delivery } = setup();
    await delivery.deliverDurable([bm('a')]);
    await tick();
    expect(await delivery.queued()).toBe(1);
    expect(delivery.lastStatus().open).toBe(false);
  });

  test('a disconnect before the ack keeps the item queued, and it re-drains on reconnect', async () => {
    const { delivery, ports } = setup();
    await delivery.deliverDurable([bm('a')]);
    const p1 = ports[0]!;
    p1.helloAck();
    await tick();
    await tick();
    expect(p1.ingests()).toHaveLength(1); // in flight

    p1.fireDisconnect(); // app closed before acking
    expect(await delivery.queued()).toBe(1); // un-acked → still queued

    delivery.flush(); // reconnect
    const p2 = ports[1]!;
    expect(p2.posted[0]).toEqual(helloMessage());
    p2.helloAck();
    await tick();
    await tick();
    expect(p2.ingests()).toHaveLength(1);
    expect(p2.ingests()[0]!.items).toEqual([bm('a')]); // same item re-sent
  });

  test('overflow surfaces via onOverflow (never silent)', async () => {
    const { delivery, overflow } = setup({ queueCapacity: 1 });
    await delivery.deliverDurable([bm('a'), bm('b')]); // second drops the oldest
    expect(overflow.at(-1)).toBe(1);
  });
});

describe('Delivery — direct path (Batch Backfill / Active Replay)', () => {
  test('posts straight to the port without enqueuing', async () => {
    const { delivery, ports } = setup();
    delivery.deliverDirect([bm('x')]);
    const port = ports[0]!;
    expect(port.ingests()).toHaveLength(1);
    expect(port.ingests()[0]!.items).toEqual([bm('x')]);
    expect(await delivery.queued()).toBe(0); // never touched the durable queue
  });

  test('reports how many items were sent, so a caller never reports a count it only attempted', () => {
    const { delivery } = setup({ sendChunk: 2 });
    expect(delivery.deliverDirect([bm('a'), bm('b'), bm('c')])).toEqual({ sent: 3, ok: true });
  });

  test('an empty send is a successful no-op', () => {
    const { delivery, ports } = setup();
    expect(delivery.deliverDirect([])).toEqual({ sent: 0, ok: true });
    expect(ports).toHaveLength(0); // never even opened a port
  });

  test('a port that cannot be opened reports nothing sent, rather than dropping silently', () => {
    const { delivery } = setup({
      connect: () => {
        throw new Error('no native host');
      },
    });
    expect(delivery.deliverDirect([bm('a')])).toEqual({ sent: 0, ok: false });
  });

  test('a port that dies mid-send reports the chunks that made it', () => {
    const ports: FakePort[] = [];
    const delivery = new Delivery({
      store: memStore(),
      hostName: 'test.host',
      sendChunk: 1,
      connect: () => {
        const p = new FakePort();
        // Die after the hello + the first ingest chunk.
        const original = p.postMessage.bind(p);
        let posts = 0;
        p.postMessage = (message: unknown) => {
          posts += 1;
          if (posts > 2) throw new Error('port closed');
          original(message);
        };
        ports.push(p);
        return p;
      },
    });
    expect(delivery.deliverDirect([bm('a'), bm('b'), bm('c')])).toEqual({ sent: 1, ok: false });
  });
});

describe('Delivery — probe', () => {
  test('resolves open with the protocol version on a hello_ack', async () => {
    const { delivery, ports } = setup({ probeTimeoutMs: 1_000 });
    const pending = delivery.probe();
    await tick();
    const port = ports[0]!;
    expect(port.posted[0]).toEqual(helloMessage());
    port.helloAck(7);
    const status = await pending;
    expect(status.open).toBe(true);
    expect(status.protocolVersion).toBe(7);
  });

  test('resolves closed when no hello_ack arrives before the timeout', async () => {
    const { delivery } = setup({ probeTimeoutMs: 10 });
    const status = await delivery.probe();
    expect(status.open).toBe(false);
  });
});

describe('Delivery — idle close', () => {
  test('closes the port after the idle window', async () => {
    const { delivery, ports } = setup({ idleCloseMs: 15 });
    delivery.deliverDirect([bm('x')]);
    const port = ports[0]!;
    expect(port.disconnected).toBe(false);
    await new Promise((r) => setTimeout(r, 40));
    expect(port.disconnected).toBe(true);
  });
});

describe('Delivery — several hosts (installed app first, then dev)', () => {
  /** Ports keyed by the host they were opened to. */
  function multi(probeTimeoutMs = 1_000) {
    const opened: Array<{ host: string; port: FakePort }> = [];
    const delivery = new Delivery({
      store: memStore(),
      hostName: ['prod.host', 'dev.host'],
      connect: (host) => {
        const port = new FakePort();
        opened.push({ host, port });
        return port;
      },
      idleCloseMs: 10_000,
      probeTimeoutMs,
      now: () => 1000,
    });
    return { delivery, opened };
  }

  test('a probe falls through to the second host when the first is closed, and later ports open there', async () => {
    const { delivery, opened } = multi();
    const pending = delivery.probe();
    await tick();
    expect(opened[0]!.host).toBe('prod.host');
    opened[0]!.port.fireDisconnect(); // relay exits: installed app closed
    await tick();
    expect(opened[1]!.host).toBe('dev.host');
    opened[1]!.port.helloAck(3);
    expect(await pending).toMatchObject({ open: true, protocolVersion: 3 });

    delivery.deliverDirect([bm('x')]);
    expect(opened[2]!.host).toBe('dev.host');
    expect(opened[2]!.port.ingests()).toHaveLength(1);
  });

  test('the first host wins when both answer', async () => {
    const { delivery, opened } = multi();
    const pending = delivery.probe();
    await tick();
    opened[0]!.port.helloAck();
    expect((await pending).open).toBe(true);
    expect(opened).toHaveLength(1);
  });

  test('closed when no host answers', async () => {
    const { delivery, opened } = multi(10);
    expect((await delivery.probe()).open).toBe(false);
    expect(opened.map((o) => o.host)).toEqual(['prod.host', 'dev.host']);
  });

  test('a durable capture moves on to the next host when the first dies before its hello_ack', async () => {
    const { delivery, opened } = multi();
    await delivery.deliverDurable([bm('a')]);
    expect(opened[0]!.host).toBe('prod.host');
    opened[0]!.port.fireDisconnect();
    expect(opened[1]!.host).toBe('dev.host');
    opened[1]!.port.helloAck();
    await tick();
    await tick();
    expect(opened[1]!.port.ingests()[0]!.items).toEqual([bm('a')]);
  });

  test('one round through the hosts, then it stops and starts from the first next time', async () => {
    const { delivery, opened } = multi();
    await delivery.deliverDurable([bm('a')]);
    opened[0]!.port.fireDisconnect();
    opened[1]!.port.fireDisconnect();
    expect(opened).toHaveLength(2); // no third attempt
    expect(await delivery.queued()).toBe(1);

    delivery.flush();
    expect(opened[2]!.host).toBe('prod.host');
  });

  test('a port that answered and then closed does not switch hosts', async () => {
    const { delivery, opened } = multi();
    await delivery.deliverDurable([bm('a')]);
    opened[0]!.port.helloAck();
    await tick();
    opened[0]!.port.fireDisconnect(); // app quit mid-session
    expect(opened).toHaveLength(1);
    delivery.flush();
    expect(opened[1]!.host).toBe('prod.host');
  });
});

// The connect consent (ADR-0060): the hello names the install, and nothing is
// sent that the desktop would refuse — what is refused stays in the queue.
describe('Delivery — connect consent', () => {
  const ID = { installId: '3f2a9c1e-7b44-4d0e-9a51-0c6f2b8d1e77', client: 'Chrome' };
  const withId = (opts: Partial<DeliveryOptions> = {}) => setup({ identity: async () => ID, ...opts });

  test('the hello carries the install id and client name', async () => {
    const { delivery, ports } = withId();
    await delivery.deliverDurable([bm('a')]);
    expect(ports[0]!.posted[0]).toEqual(helloMessage(ID));
    expect((ports[0]!.posted[0] as { installId?: string }).installId).toBe(ID.installId);
  });

  test('no port opens before the id is known, so no hello goes out without it', async () => {
    let release: (id: typeof ID) => void = () => {};
    const { delivery, ports } = setup({ identity: () => new Promise((r) => (release = r)) });
    delivery.flush();
    await tick();
    expect(ports).toHaveLength(0);
    release(ID);
    await tick();
    await tick();
    expect(ports).toHaveLength(1);
    expect(ports[0]!.posted[0]).toEqual(helloMessage(ID));
  });

  test('pending: nothing drains, the capture stays queued, and the port waits for the answer', async () => {
    const { delivery, ports } = withId({ idleCloseMs: 5 });
    await delivery.deliverDurable([bm('a')]);
    const port = ports[0]!;
    port.send({ type: 'hello_ack', protocolVersion: 5, pairing: 'pending' });
    await tick();
    await new Promise((r) => setTimeout(r, 20)); // past the idle close
    expect(port.ingests()).toHaveLength(0);
    expect(port.disconnected).toBe(false); // held open to hear the answer
    expect(await delivery.queued()).toBe(1);
    expect(delivery.lastStatus().pairing).toBe('pending');
    expect(delivery.lastStatus().pairCode).toMatch(/^[A-Z2-9]{4}$/);
  });

  test('Allow, pushed on the waiting port, drains the queue', async () => {
    const { delivery, ports } = withId();
    await delivery.deliverDurable([bm('a'), bm('b')]);
    const port = ports[0]!;
    port.send({ type: 'hello_ack', protocolVersion: 5, pairing: 'pending' });
    await tick();
    port.send({ type: 'pairing', pairing: 'approved' });
    await tick();
    await tick();
    expect(port.ingests()).toEqual([ingestMessage(1, [bm('a'), bm('b')])]);
    port.ingestAck(1);
    await tick();
    await tick();
    expect(await delivery.queued()).toBe(0);
  });

  test('a not_paired refusal keeps the batch queued and re-sends it after Allow', async () => {
    const { delivery, ports } = withId();
    await delivery.deliverDurable([bm('a')]);
    const port = ports[0]!;
    port.helloAck(5); // an older answer said nothing about pairing
    await tick();
    await tick();
    expect(port.ingests()).toHaveLength(1);
    port.send({ type: 'error', code: 'not_paired', requestId: 1 });
    await tick();
    expect(await delivery.queued()).toBe(1); // refused, not lost
    expect(delivery.lastStatus().pairing).toBe('pending');

    port.send({ type: 'pairing', pairing: 'approved' });
    await tick();
    await tick();
    expect(port.ingests()).toHaveLength(2);
    expect(port.ingests()[1]!.items).toEqual([bm('a')]);
  });

  test("Don't allow closes the port and keeps the queue; a direct send is refused", async () => {
    const { delivery, ports } = withId();
    await delivery.deliverDurable([bm('a')]);
    const port = ports[0]!;
    port.send({ type: 'hello_ack', protocolVersion: 5, pairing: 'denied' });
    await tick();
    expect(port.disconnected).toBe(true);
    expect(await delivery.queued()).toBe(1);
    expect(delivery.deliverDirect([bm('b')])).toEqual({ sent: 0, ok: false });
  });

  test('a probe reports pairing; one that finds it allowed after a wait flushes the queue', async () => {
    let answer: 'pending' | 'approved' = 'pending';
    const ports: FakePort[] = [];
    const delivery = new Delivery({
      store: memStore(),
      hostName: 'test.host',
      identity: async () => ID,
      probeTimeoutMs: 50,
      idleCloseMs: 10_000,
      connect: () => {
        const p = new FakePort();
        ports.push(p);
        // Answer every hello as the desktop would.
        const post = p.postMessage.bind(p);
        p.postMessage = (m: unknown) => {
          post(m);
          if ((m as { type?: string }).type === 'hello') {
            queueMicrotask(() => p.send({ type: 'hello_ack', protocolVersion: 5, pairing: answer }));
          }
        };
        return p;
      },
    });
    await delivery.deliverDurable([bm('a')]);
    await tick();
    expect((await delivery.probe()).pairing).toBe('pending');
    answer = 'approved';
    const status = await delivery.probe();
    expect(status.pairing).toBe('approved');
    await tick();
    await tick();
    expect(ports.some((p) => p.ingests().length > 0)).toBe(true);
  });

  test('onDelivered reports each acked capture with its status (the popup\'s "Saved")', async () => {
    const delivered: Array<{ id: string; status: string | undefined }> = [];
    const { delivery, ports } = withId({
      onDelivered: (items) => delivered.push(...items.map((i) => ({ id: (i.bookmark as RawBookmark).sourceId, status: i.status }))),
    });
    await delivery.deliverDurable([bm('a')]);
    const port = ports[0]!;
    port.send({ type: 'hello_ack', protocolVersion: 5, pairing: 'approved' });
    await tick();
    await tick();
    port.ingestAck(1, [{ index: 0, status: 'stored' }]);
    expect(delivered).toEqual([{ id: 'a', status: 'stored' }]);
  });
});

// Popup v2: one message, one reply — a file to save, the media question.
describe('Delivery — request / reply', () => {
  const ID = { installId: '3f2a9c1e-7b44-4d0e-9a51-0c6f2b8d1e77', client: 'Chrome' };

  test('waits for an allowed hello, sends, and resolves with the matching reply; the library name is kept', async () => {
    const { delivery, ports } = setup({ identity: async () => ID });
    const pending = delivery.request<{ type: string; status: string }>(
      (requestId) => ({ type: 'save_file', requestId, name: 'a.png', data: 'x' }),
      'file_ack',
    );
    await tick();
    await tick();
    const port = ports[0]!;
    port.send({ type: 'hello_ack', protocolVersion: 5, pairing: 'approved', library: 'Reading' });
    await tick();
    const sent = port.posted.find((m) => (m as { type?: string }).type === 'save_file') as { requestId: number };
    expect(sent).toBeDefined();
    port.send({ type: 'file_ack', requestId: sent.requestId, status: 'stored' });
    expect(await pending).toMatchObject({ type: 'file_ack', status: 'stored' });
    expect(delivery.lastStatus().library).toBe('Reading');
  });

  test('a pending install is answered not_paired without sending anything', async () => {
    const { delivery, ports } = setup({ identity: async () => ID });
    const pending = delivery.request((requestId) => ({ type: 'media', requestId }), 'media_ack');
    await tick();
    await tick();
    ports[0]!.send({ type: 'hello_ack', protocolVersion: 5, pairing: 'pending' });
    expect(await pending).toEqual({ error: 'not_paired' });
    expect(ports[0]!.posted.some((m) => (m as { type?: string }).type === 'media')).toBe(false);
  });

  test('a closed app answers closed', async () => {
    const { delivery, ports } = setup({ identity: async () => ID });
    const pending = delivery.request((requestId) => ({ type: 'media', requestId }), 'media_ack');
    await tick();
    await tick();
    ports[0]!.fireDisconnect();
    expect(await pending).toEqual({ error: 'closed' });
  });

  test('a refusal of the request itself comes back as its error', async () => {
    const { delivery, ports } = setup({ identity: async () => ID });
    const pending = delivery.request((requestId) => ({ type: 'media', requestId }), 'media_ack');
    await tick();
    await tick();
    const port = ports[0]!;
    port.send({ type: 'hello_ack', protocolVersion: 5 });
    await tick();
    const sent = port.posted.find((m) => (m as { type?: string }).type === 'media') as { requestId: number };
    port.send({ type: 'error', code: 'not_paired', requestId: sent.requestId });
    expect(await pending).toEqual({ error: 'not_paired' });
  });
});
