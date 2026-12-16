// The MAIN-world interceptor and the ISOLATED orchestrator run on the same x.com
// page but in separate JS contexts; they talk over `window.postMessage`. This
// module is the PURE protocol — message shape + a strict guard — so it unit-tests
// with no DOM or `chrome.*` (ADR-0035 topology).
//
// Trust model: the MAIN script and x.com's own page scripts share the MAIN world,
// and same-world postMessage is observable to all of them, so NO true secret can
// be established between our two scripts. The real boundary is therefore "same
// frame, same origin": we only accept messages whose `source === window` (this
// frame, not an iframe) and `origin === https://x.com`. The per-load nonce is a
// correlation tag pinned to the first message seen; it disambiguates our traffic
// from unrelated page `postMessage`s but is NOT a security control. (Known minor
// limitation: a hostile same-world emitter that posts our envelope first could
// pin a bogus nonce and self-DoS capture for the page's lifetime — no data leak.
// A stricter handshake is possible but can't beat the observability limit above.)

/** Stable tag identifying our bridge traffic among all page `postMessage`s. */
export const BRIDGE_SOURCE = 'siraf-x-interceptor';

/** What the MAIN interceptor tees to the ISOLATED orchestrator for one call. */
export interface InterceptPayload {
  /** GraphQL operation name (from `operationFromUrl`), e.g. `CreateBookmark`. */
  op: string;
  url: string;
  status: number;
  /** Raw request body — carries `variables.tweet_id` for `CreateBookmark`. */
  requestBody: string | null;
  /** Raw response text — parsed/cached by the orchestrator. */
  responseBody: string | null;
}

/** The envelope on the wire between the two worlds. */
export interface BridgeMessage {
  source: typeof BRIDGE_SOURCE;
  nonce: string;
  payload: InterceptPayload;
}

export function makeBridgeMessage(nonce: string, payload: InterceptPayload): BridgeMessage {
  return { source: BRIDGE_SOURCE, nonce, payload };
}

/** The `MessageEvent` fields we trust-check — narrowed so this stays DOM-free. */
export interface IncomingEvent {
  data: unknown;
  origin: string;
  source: unknown;
}

function isBridgeMessage(data: unknown): data is BridgeMessage {
  if (typeof data !== 'object' || data === null) return false;
  const m = data as Record<string, unknown>;
  return (
    m['source'] === BRIDGE_SOURCE &&
    typeof m['nonce'] === 'string' &&
    typeof m['payload'] === 'object' &&
    m['payload'] !== null
  );
}

/**
 * Stateful guard for the ISOLATED side. Returns the payload of a message that is
 * same-frame, same-origin, ours, and carries the pinned per-load nonce — or
 * `null` for anything else.
 */
export class BridgeReceiver {
  private pinnedNonce: string | null = null;

  constructor(
    private readonly expectedOrigin: string,
    /** The page `window`; a valid message has `event.source === self`. */
    private readonly self: unknown,
  ) {}

  accept(event: IncomingEvent): InterceptPayload | null {
    if (event.source !== this.self) return null;
    if (event.origin !== this.expectedOrigin) return null;
    if (!isBridgeMessage(event.data)) return null;
    if (this.pinnedNonce === null) this.pinnedNonce = event.data.nonce;
    if (event.data.nonce !== this.pinnedNonce) return null;
    return event.data.payload;
  }
}
