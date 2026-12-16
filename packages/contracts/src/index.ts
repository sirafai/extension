// @siraf/contracts — the single source of truth for the extension<->desktop wire.
//
// Slice A (ADR-0029) ships only the pure data contract + version helpers.
// `SourceAdapter` and the wire message envelope are deferred to their first
// consumer slices (the first adapter; the transport slice).
//
// Pure package: no Node (`node:*`) and no DOM imports — importable from both an
// MV3 extension and Electron (ADR-0011).

// --- Schemas (the source of truth) ---
export {
  platformSchema,
  mediaSchema,
  authorSchema,
  linkSchema,
  articleSchema,
  threadPartSchema,
  threadSchema,
  quotedPostSchema,
  rawBookmarkSchema,
} from './schema';

// --- Types (derived from the schemas via z.infer) ---
export type {
  Platform,
  Media,
  Author,
  Link,
  Article,
  ThreadPart,
  Thread,
  QuotedPost,
  RawBookmark,
  ZodIssue,
} from './schema';

// --- Parse helpers (total, never-throwing) ---
export { parseRawBookmark, parseBatch } from './parse';
export type { ParseResult, BatchResult, BatchItemError } from './parse';

// --- Version / compatibility ---
export { PROTOCOL_VERSION, MIN_SUPPORTED_VERSION, RAW_CAPTURE_VERSION, versionCompat } from './version';
export type { VersionCompat } from './version';

// --- Wire protocol envelope (ADR-0026) — the native-messaging message types ---
export {
  helloMessageSchema,
  ingestMessageSchema,
  saveFileMessageSchema,
  mediaMessageSchema,
  clientMessageSchema,
  parseClientMessage,
  pairCode,
  rawCaptureSchema,
  rawCaptureSourceSchema,
  isRawCapture,
} from './wire';
export type {
  IngestStatus,
  ItemResult,
  HelloMessage,
  IngestMessage,
  ClientMessage,
  ParseClientResult,
  HelloAck,
  IngestAck,
  ErrorMessage,
  ServerMessage,
  Pairing,
  PairingUpdate,
  SaveFileMessage,
  MediaMessage,
  FileAck,
  MediaAck,
  RawCapture,
  RawCaptureSource,
  FollowUps,
} from './wire';
