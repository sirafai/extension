// Wire-protocol version + compatibility classification (ADR-0029).
//
// PROTOCOL_VERSION is a monotonic integer stamping the ingest payload. Tolerance
// is asymmetric: `newer_than_supported` is handled LENIENTLY by the caller
// (attempt the parse — the extension auto-updates ahead of the desktop, so this
// is the common case and dropping a payer's bookmarks is the worse failure),
// while `too_old` is rejected with an "update the extension" surface.

/** The version this build speaks. */
// v2 (ADR-0053): RawBookmark gained `article` and `links`. Unknown fields strip,
// so a v2 extension talking to a v1 desktop degrades to the old shape rather
// than failing the item — which is exactly the tolerance ADR-0029 specified.
// v3 (ADR-0053 amendment): RawBookmark gained `thread`. The SAME field-addition
// event that took v1 → v2, so it bumps for the same reason: without it a
// thread-capable extension is indistinguishable from one that is not, an older
// desktop strips `thread` silently, and the reader gets no thread and no
// explanation. Making that visible is the whole job of a monotonic stamp.
// v4 (ADR-0054): `Platform` gained `instagram`. A closed-enum addition is a
// version event (ADR-0029): an older desktop hard-rejects the unknown platform
// with `needs-newer-desktop`, and the stamp is how that is told apart from noise.
// v4 (ADR-0055): `Platform` gained `pinterest`. A closed enum value cannot be
// stripped, so an older desktop hard-rejects a Pinterest item as
// `needs-newer-desktop` (ADR-0029); the bump is what lets the extension tell.
// v5 (ADR-0061): the extension is open source and no longer parses. An ingest
// item may be a `RawCapture` — what the page itself fetched or showed — which
// the app parses with its own adapters. A plain `RawBookmark` item still
// parses as before, so captures already queued in the old shape are kept. The
// bump is what tells a v5 extension not to hand raw captures to an older app,
// which would read them as invalid items and ack them away.
export const PROTOCOL_VERSION = 5 as const;

/** The first version whose app parses `RawCapture` items. */
export const RAW_CAPTURE_VERSION = 5 as const;

/** The oldest incoming version this build still accepts. */
export const MIN_SUPPORTED_VERSION = 1 as const;

/** How an incoming protocol version relates to what this build supports. */
export type VersionCompat = 'ok' | 'too_old' | 'newer_than_supported';

/**
 * Classify an incoming protocol version:
 *   - `< MIN_SUPPORTED_VERSION` -> `too_old`
 *   - `> PROTOCOL_VERSION`      -> `newer_than_supported`
 *   - otherwise                 -> `ok`
 */
export function versionCompat(incoming: number): VersionCompat {
  if (incoming < MIN_SUPPORTED_VERSION) return 'too_old';
  if (incoming > PROTOCOL_VERSION) return 'newer_than_supported';
  return 'ok';
}
