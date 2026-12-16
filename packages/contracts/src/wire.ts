// The native-messaging Wire Protocol ENVELOPE (ADR-0026) — the versioned
// tagged-union of messages the extension and desktop exchange. The shared seam,
// so it lives beside RawBookmark + PROTOCOL_VERSION (ADR-0029).
//
// This module is PURE (no framing): the 4-byte length-prefix framing is a
// desktop-only concern (the relay byte-copies frames; the receiver de-frames),
// because the extension uses chrome.runtime ports which frame transparently. So
// nothing here imports `node:*`/Buffer, and the module stays importable from MV3.
//
// Item outcomes: parse-level (`invalid` / `unsupported_version`) plus the
// identity-dedup outcomes the real Ingest Sink returns (S8.1, ADR-0009/0019):
// `stored` (new row), `duplicate` (already had it, live), `tombstoned` (already
// had it, user-deleted — never re-ingested). `skipped` (#86): a VALID item the sink
// deliberately did not store — a non-web Chrome bookmark (`chrome://`, `javascript:`,
// `file://`, `data:`) filtered by `keepForLibrary` — distinct from `invalid`
// (parse/validation failure). The S4 stub's placeholder `accepted` is gone now that
// a real sink reports a real outcome.

import { z } from 'zod';

import type { ZodIssue } from './schema';

/**
 * WHAT THE PAGE ITSELF FETCHED OR SHOWED, unparsed (ADR-0061, protocol v5).
 *
 * The extension is open source; the parsers that turn a platform's responses
 * into a `RawBookmark` are the app's. So the extension sends what it captured —
 * a response body, the node a click referred to, a page's visible cards — and
 * the app parses it. `source` says what kind of capture it is, so the app knows
 * which parser and which rules apply:
 *
 *   x.response          a GraphQL response body (`op` names the operation).
 *                       `context.only` limits it to those post ids;
 *                       `context.store === false` asks only for follow-ups.
 *   x.tweet             a bookmark click: the post's node as cached from the
 *                       page's own traffic, or null (`context.tweetId`).
 *   x.thread            a conversation fetched for a saved post
 *                       (`context.conversationId`, `handle`, `saved` ids).
 *   instagram.feed      a saved-feed page (`context.feedStartedAt`, `page`).
 *   instagram.save      a Save click: the post's cached node or null
 *                       (`context.mediaId`).
 *   pinterest.page      the page's own feed responses and visible cards
 *                       (`payload.responses`, `payload.cards`; `context.page`,
 *                       `context.heading`).
 */
export const rawCaptureSourceSchema = z.enum([
  'x.response',
  'x.tweet',
  'x.thread',
  'instagram.feed',
  'instagram.save',
  'pinterest.page',
]);
export type RawCaptureSource = z.infer<typeof rawCaptureSourceSchema>;

export const rawCaptureSchema = z.object({
  kind: z.literal('raw'),
  source: rawCaptureSourceSchema,
  /** The operation or endpoint kind a response came from. */
  op: z.string().max(120).optional(),
  /** The request URL, or the page's URL. */
  url: z.string().max(4096).optional(),
  payload: z.unknown(),
  context: z.record(z.string(), z.unknown()).optional(),
  /** ms epoch, when the extension captured it (a click's save time). */
  capturedAt: z.number().int(),
});
export type RawCapture = z.infer<typeof rawCaptureSchema>;

/** Whether an ingest item is a `RawCapture` (else it is a `RawBookmark`). */
export function isRawCapture(item: unknown): boolean {
  return typeof item === 'object' && item !== null && (item as { kind?: unknown }).kind === 'raw';
}

/**
 * What the app asks the extension to fetch next, having parsed a capture
 * (ADR-0053, moved app-side by ADR-0061): Article bodies X sent only the card
 * of, and the conversations a saved post may be a thread in. Fetched in the
 * x.com tab by the reader's own session, then sent back as raw captures.
 */
export interface FollowUps {
  articles: string[];
  threads: Array<{ conversationId: string; handle: string; saved: string[] }>;
}

/** Per-item ingest outcome that crosses the wire (ADR-0009 / ADR-0026). */
export type IngestStatus =
  | 'stored'
  | 'duplicate'
  | 'tombstoned'
  | 'skipped'
  | 'invalid'
  | 'unsupported_version';

/** One item's result in an ingest ack, tagged with its position in the batch. */
export interface ItemResult {
  index: number;
  status: IngestStatus;
}

// --- Client → Desktop (inbound; the desktop validates these) ---------------

/**
 * Liveness + version-negotiation open (ADR-0026).
 *
 * `installId` / `client` are the connect consent's identity (ADR-0060): a random
 * id the extension makes once and keeps, and its own name for itself
 * ("Chrome"). Optional on the wire so a hello parses either way; a desktop that
 * asks for consent refuses ingest from a connection whose hello had no id.
 */
export const helloMessageSchema = z.object({
  type: z.literal('hello'),
  protocolVersion: z.number().int(),
  installId: z.string().min(8).max(64).optional(),
  client: z.string().max(40).optional(),
});
export type HelloMessage = z.infer<typeof helloMessageSchema>;

/**
 * One batch of captured items. `items` is deliberately `unknown[]`, NOT
 * `RawBookmark[]`: validating per-item here would let a single malformed bookmark
 * fail the whole envelope. The receiver runs `parseBatch` over `items` so one bad
 * tweet is skipped-and-collected, never aborting the batch (ADR-0029).
 */
export const ingestMessageSchema = z.object({
  type: z.literal('ingest'),
  protocolVersion: z.number().int(),
  requestId: z.number().int(),
  items: z.array(z.unknown()),
});
export type IngestMessage = z.infer<typeof ingestMessageSchema>;

/**
 * A file the popup made or was handed (a screenshot, a picked file), saved as
 * the bytes themselves (popup v2). `data` is base64; the page it came from rides
 * along so the save links back to it. Answered by a `file_ack`.
 */
export const saveFileMessageSchema = z.object({
  type: z.literal('save_file'),
  protocolVersion: z.number().int(),
  requestId: z.number().int(),
  name: z.string().min(1).max(200),
  data: z.string().min(1),
  pageUrl: z.string().max(4096).optional(),
  pageTitle: z.string().max(1000).optional(),
});
export type SaveFileMessage = z.infer<typeof saveFileMessageSchema>;

/**
 * "Is the page in this tab saved, and is any of its media not on this Mac yet?"
 * With `download`, also start fetching what is missing (the app's own media
 * download, as opening the item would). Answered by a `media_ack`.
 */
export const mediaMessageSchema = z.object({
  type: z.literal('media'),
  protocolVersion: z.number().int(),
  requestId: z.number().int(),
  url: z.string().min(1).max(4096),
  download: z.boolean(),
});
export type MediaMessage = z.infer<typeof mediaMessageSchema>;

/** Everything the desktop may receive. */
export const clientMessageSchema = z.discriminatedUnion('type', [
  helloMessageSchema,
  ingestMessageSchema,
  saveFileMessageSchema,
  mediaMessageSchema,
]);
export type ClientMessage = z.infer<typeof clientMessageSchema>;

/** Tagged result of validating one inbound message. Never throws. */
export type ParseClientResult =
  | { ok: true; value: ClientMessage }
  | { ok: false; issues: ZodIssue[] };

/** Validate an inbound message against the envelope. Mirrors `parseRawBookmark`. */
export function parseClientMessage(input: unknown): ParseClientResult {
  const result = clientMessageSchema.safeParse(input);
  if (result.success) return { ok: true, value: result.data };
  return { ok: false, issues: result.error.issues };
}

// --- Desktop → Client (outbound; the desktop constructs these) -------------

/**
 * Whether the desktop lets THIS install save into the library (ADR-0060).
 * `pending`: the owner has not answered yet; `denied`: "Don't allow", or revoked.
 */
export type Pairing = 'approved' | 'pending' | 'denied';

/** Reply to `hello`: the desktop's app + protocol version for negotiation. */
export interface HelloAck {
  type: 'hello_ack';
  appVersion: string;
  protocolVersion: number;
  /** Absent from a desktop that does not ask for consent: read it as `approved`. */
  pairing?: Pairing;
  /** The code Siraf shows beside its question (`pairCode(installId)`). */
  pairCode?: string;
  /** The open library's name, for the popup's header. Only to an allowed install. */
  library?: string;
}

/** What became of a `save_file`. */
export interface FileAck {
  type: 'file_ack';
  requestId: number;
  status: 'stored' | 'duplicate' | 'tombstoned' | 'skipped' | 'failed';
  reason?: string;
}

/** The answer to `media`: is the page saved, how many of its media files are
 *  not on this Mac, and whether a download was started. */
export interface MediaAck {
  type: 'media_ack';
  requestId: number;
  found: boolean;
  missing: number;
  downloading: boolean;
}

/**
 * Sent unasked on an open connection when the owner answers the question, or
 * revokes the extension later — so a waiting extension drains its queue without
 * reconnecting.
 */
export interface PairingUpdate {
  type: 'pairing';
  pairing: Pairing;
}

/** Per-item results for one ingest batch, correlated by `requestId`. */
export interface IngestAck {
  type: 'ingest_ack';
  requestId: number;
  results: ItemResult[];
  /** Raw captures in this batch that want more fetched (protocol v5). */
  followUps?: FollowUps;
}

/** A protocol-level error (e.g. a frame/message the desktop could not handle). */
export interface ErrorMessage {
  type: 'error';
  /** `not_paired`: an ingest from an install the owner has not allowed. Nothing
   *  in the batch was stored; the extension keeps it queued. */
  code: string;
  /** The refused ingest's `requestId`, when the error answers one. */
  requestId?: number;
}

/** Everything the desktop may send back. */
export type ServerMessage = HelloAck | IngestAck | ErrorMessage | PairingUpdate | FileAck | MediaAck;

// --- The connect consent's short code (ADR-0060) ---------------------------

/** No 0/O, 1/I/L: it is read off one screen and matched against another. */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/**
 * Four characters derived from an install id, shown in the popup AND in Siraf's
 * question, so the owner can tell the question belongs to the extension in front
 * of them. Each side computes it from the id it holds; nothing secret.
 * FNV-1a, 32-bit: stable across JS engines, no `crypto` needed in either world.
 */
export function pairCode(installId: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < installId.length; i += 1) {
    hash ^= installId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  let code = '';
  for (let i = 0; i < 4; i += 1) {
    code += CODE_ALPHABET[hash % CODE_ALPHABET.length];
    hash = Math.floor(hash / CODE_ALPHABET.length);
  }
  return code;
}
