// Builders for the client→desktop native-messaging envelope (ADR-0026). Typed by
// `@siraf/contracts` so the SW can't drift from the wire shape the desktop parses.

import { PROTOCOL_VERSION } from '@siraf/contracts';
import type { HelloMessage, IngestMessage } from '@siraf/contracts';

import type { CaptureItem } from './raw-capture';

/** Who this extension is to Siraf's connect consent (ADR-0060). */
export interface Identity {
  /** Random, made once per install and kept in `chrome.storage.local`. */
  installId: string;
  /** Its own name for itself, shown in Siraf's question: "Chrome". */
  client: string;
}

/** Liveness + version-negotiation open, sent once per native-port connection.
 *  With an identity, it also names the install for the connect consent. */
export function helloMessage(identity?: Identity): HelloMessage {
  return identity
    ? { type: 'hello', protocolVersion: PROTOCOL_VERSION, installId: identity.installId, client: identity.client }
    : { type: 'hello', protocolVersion: PROTOCOL_VERSION };
}

/** One ingest batch, correlated to its ack by `requestId`. */
export function ingestMessage(requestId: number, items: CaptureItem[]): IngestMessage {
  return { type: 'ingest', protocolVersion: PROTOCOL_VERSION, requestId, items };
}
