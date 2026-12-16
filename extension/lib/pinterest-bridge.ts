// The MAIN-world tee and the ISOLATED orchestrator on pinterest.com talk over
// `window.postMessage`. This is the PURE protocol — message shapes and the guard
// that decides whether to believe one — so it unit-tests with no DOM
// (ADR-0055; same topology and the same honesty about trust as `bridge.ts`).
//
// Trust: page scripts share the MAIN world, so no secret can be established
// between our two scripts. The boundary is "this frame, this origin"; a hostile
// page script could post a fake tee, and the worst it buys is a pin the owner
// then has to click to save. Nothing here carries a credential: the tee is the
// resource NAME, the status, and the response body the page already received —
// never a URL's query, a header, a cookie or a request body.

export const PINTEREST_TEE = 'siraf-pinterest-tee';
export const PINTEREST_ARM = 'siraf-pinterest-arm';

export interface TeePayload {
  /** `BoardFeedResource`, `PinResource`, … — from the path, nothing else. */
  resource: string;
  status: number;
  body: string;
}

/** The resource name of a same-origin `/resource/<Name>Resource/get/` request, or null. */
export function resourceFromUrl(url: string, pageOrigin: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url, pageOrigin);
  } catch {
    return null;
  }
  if (parsed.origin !== pageOrigin) return null;
  const m = /^\/resource\/([A-Za-z]+Resource)\/get\/?$/.exec(parsed.pathname);
  return m?.[1] ?? null;
}

export const makeTee = (payload: TeePayload): { source: typeof PINTEREST_TEE; payload: TeePayload } => ({
  source: PINTEREST_TEE,
  payload,
});

export const makeArm = (on: boolean): { source: typeof PINTEREST_ARM; on: boolean } => ({
  source: PINTEREST_ARM,
  on,
});

/** The `MessageEvent` fields the guards read — narrowed so this stays DOM-free. */
export interface IncomingEvent {
  data: unknown;
  origin: string;
  source: unknown;
}

function dict(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

const fromHere = (event: IncomingEvent, origin: string, self: unknown): boolean =>
  event.source === self && event.origin === origin;

export function acceptTee(event: IncomingEvent, origin: string, self: unknown): TeePayload | null {
  if (!fromHere(event, origin, self)) return null;
  const m = dict(event.data);
  if (m?.['source'] !== PINTEREST_TEE) return null;
  const p = dict(m['payload']);
  if (!p) return null;
  const { resource, status, body } = p;
  if (typeof resource !== 'string' || typeof status !== 'number' || typeof body !== 'string') return null;
  return { resource, status, body };
}

/** `true`/`false` for an arm message from this frame and origin, else null. */
export function acceptArm(event: IncomingEvent, origin: string, self: unknown): boolean | null {
  if (!fromHere(event, origin, self)) return null;
  const m = dict(event.data);
  if (m?.['source'] !== PINTEREST_ARM) return null;
  return m['on'] === true;
}
