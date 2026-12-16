// The headers X's GraphQL needs for the Article / thread fetch (ADR-0053), built
// from what the page already exposes. Pure, so it is tested without a page.

/**
 * The headers X's GraphQL requires, built from what the page already exposes.
 *
 * Neither value is harvested from the reader: `authorization` is the public web
 * constant X ships in its own JavaScript, and `x-csrf-token` is the `ct0`
 * cookie, which is not HttpOnly precisely because X's own client reads it the
 * same way. The session itself rides on cookies the browser attaches, which is
 * why this needs no `cookies` permission (ADR-0035's A+ set is unchanged).
 *
 * Returns null when there is no `ct0` — a signed-out reader, where the request
 * would be refused anyway and asking would be pointless noise against X.
 */
export function xAuthHeaders(
  cookie: string,
  bearer: string | null,
): Record<string, string> | null {
  const ct0 = /(?:^|;\s*)ct0=([^;]+)/.exec(cookie)?.[1];
  /* Both or neither. The bearer is READ FROM X'S OWN BUNDLE at runtime rather
     than baked in (see `x-bearer`): the copy that was a constant had been
     truncated at the `=` and signed every request into a 401, which the queue
     read as a signed-out account and stopped for the session. Without either
     value the request would be refused anyway, so not asking is the answer. */
  if (!ct0 || !bearer) return null;
  return { authorization: bearer, 'x-csrf-token': ct0 };
}
