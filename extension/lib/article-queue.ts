// The Article body queue (ADR-0053).
//
// This is the ONE place Siraf generates X traffic instead of watching it. The
// stub for an Article — title, preview, cover — rides along in the bookmarks
// timeline and costs nothing, but the BODY only comes back from a
// `TweetResultsByRestIds` call asked with the article field toggles, and the
// desktop has no X credentials to ask with. So the extension asks.
//
// ADR-0035 made passive scroll the default and put active replay behind a build
// flag, because active work carries the account risk. This is a deliberate,
// narrow exception, and it is narrow in four specific ways:
//
//   - read-only: it fetches, it never mutates;
//   - first-party: X's own client issues this exact operation to render an
//     article, with the same toggles bar one;
//   - batched by X's own design, at the batch size X itself uses;
//   - only for posts the reader has ALREADY bookmarked.
//
// It also yields: it runs only while the tab is idle, it paces between batches,
// and it stops the moment X pushes back. Back-off and response classification
// are the shared account-safety core (`x-safety`), not a second copy.
//
// Pure-ish and inert: fetch, clock and the idle test are all injected, so the
// whole thing is unit-testable with no network, no timers and no `chrome.*`.

import { ARTICLE_BATCH_SIZE, ARTICLE_FIELD_TOGGLES, X_OPERATIONS } from './routes/x';

import { classifyResponse, nextBackoffMs } from './x-safety';

/** Pace between batches. Well above X's own client, which fires these back to back. */
export const ARTICLE_PACE_MS = 4_000;

/** The captured request Siraf models its own call on. */
export interface ArticleTemplate {
  url: string;
  headers: Record<string, string>;
}

export interface ArticleQueueDeps {
  /** The most recent captured request FOR THAT OPERATION, or null before one
   *  has been seen.
   *
   *  Per operation, not one template for everything. X's GraphQL path is
   *  `/i/api/graphql/<queryId>/<OperationName>` and the query id belongs to the
   *  operation — so a `TweetDetail` built on a `Bookmarks` template names an
   *  endpoint X does not serve. It answers, the response is not a conversation,
   *  and the thread quietly never arrives. Pinning one instead is what ADR-0013
   *  forbids: X rotates them every deploy. So each operation waits for a request
   *  of its own to model, and asks for nothing until it has seen one. */
  template: (operation: string) => ArticleTemplate | null;
  /** Injected fetch: returns the HTTP status and the parsed JSON body. */
  fetchBatch: (url: string, ids: string[]) => Promise<{ status: number; body: unknown }>;
  /** Injected delay, so tests don't wait and the loop stays pure. */
  sleep: (ms: number) => Promise<void>;
  /** The idle gate — false while the tab is doing something the reader cares about. */
  canRun: () => boolean;
  /** Where an Article batch's response goes, raw: the app parses it (ADR-0061)
   *  and stores the bodies onto the saves. */
  onArticles: (body: unknown) => void;
  /** A conversation, raw. Handed back unparsed because only the caller knows
   *  whose chain it wants out of it — see the note at the drain.
   *
   *  Returning FALSE means the response was not a conversation at all, so the
   *  id is released and a later drain may ask again. Anything else means the
   *  question is answered — including "this author posted once here", which is a
   *  real answer and must not be asked twice. */
  onConversation?: (conversationId: string, body: unknown) => boolean | void;
}

/** WHAT AN ID IS FOR — an Article's body, or a thread's other posts. */
export type FetchKind = 'article' | 'thread';

interface QueuedId {
  id: string;
  kind: FetchKind;
}

export interface ArticleQueue {
  /** Queue ids to fetch. Ids already fetched or queued are ignored; the same id
   *  may be queued once for each KIND, because they ask different questions. */
  enqueue: (sourceIds: string[], kind?: FetchKind) => void;
  /** Drain what's queued, in paced batches. Returns when the queue empties or X pushes back. */
  drain: () => Promise<void>;
  /** How many ids are still waiting. */
  readonly pending: number;
}

/**
 * Build the article-body request from a captured one.
 *
 * The query-id is REUSED from whatever request was intercepted rather than
 * hard-coded: X rotates it on every deploy, and a pinned one would 404 within
 * days (ADR-0013). Only the operation name, the variables and the field toggles
 * are ours.
 */
export function articleFetchUrl(templateUrl: string, ids: string[]): string {
  const base = templateUrl.split(/[?#]/, 1)[0] ?? templateUrl;
  const path = base.replace(/\/[^/]+$/, `/${X_OPERATIONS.tweetResultsByRestIds}`);
  const variables = {
    tweetIds: ids,
    includePromotedContent: false,
    withBirdwatchNotes: false,
    withVoice: false,
    withCommunity: false,
  };
  // The `features` block rides along from the captured request untouched. It is
  // X's own flag set for this session; inventing one would both drift from what
  // the client actually sends and risk asking for a feature the account lacks.
  const features = /[?&]features=([^&]+)/.exec(templateUrl)?.[1] ?? '%7B%7D';
  return (
    `${path}?variables=${encodeURIComponent(JSON.stringify(variables))}` +
    `&features=${features}` +
    `&fieldToggles=${encodeURIComponent(JSON.stringify(ARTICLE_FIELD_TOGGLES))}`
  );
}

/**
 * Build the CONVERSATION request from a captured one.
 *
 * `TweetDetail` returns a whole conversation — the author's own chain plus
 * everyone replying to it — and it takes one `focalTweetId`, so unlike the
 * batched article fetch there is nothing to batch. The query-id is reused from
 * whatever was intercepted, for the same reason as above: X rotates it.
 */
export function conversationFetchUrl(templateUrl: string, conversationId: string): string {
  const base = templateUrl.split(/[?#]/, 1)[0] ?? templateUrl;
  const path = base.replace(/\/[^/]+$/, `/${X_OPERATIONS.tweetDetail}`);
  const variables = {
    focalTweetId: conversationId,
    includePromotedContent: false,
    withBirdwatchNotes: false,
    withVoice: false,
    withCommunity: false,
    withQuickPromoteEligibilityTweetFields: false,
  };
  const features = /[?&]features=([^&]+)/.exec(templateUrl)?.[1] ?? '%7B%7D';
  return (
    `${path}?variables=${encodeURIComponent(JSON.stringify(variables))}` +
    `&features=${features}` +
    `&fieldToggles=${encodeURIComponent(JSON.stringify(ARTICLE_FIELD_TOGGLES))}`
  );
}

export function createArticleQueue(deps: ArticleQueueDeps): ArticleQueue {
  /* WHAT EACH ID IS FOR. Two fetches share this queue because what carries the
     account risk — the pacing, the back-off, the idle gate, the halt on a
     challenge — is the part there should be exactly one of. What differs is
     only the request: an Article body takes `tweetIds[]` and batches four at a
     time; a thread is one `TweetDetail` per conversation and cannot batch at
     all. So the KIND travels with the id and decides the batch size and the
     URL, and nothing else forks. */
  const waiting: QueuedId[] = [];
  const seen = new Set<string>(); // queued or already fetched — never asked twice
  /* A signed-out or challenged account STOPS this for the session. Retrying
     into a challenge is how a tool gets an account locked, and an article body
     is never worth that — the stub still renders, and the body can arrive on a
     later session. Rate limiting is different: it is X asking for patience, so
     the batch goes back on the queue for the next drain. */
  let halted = false;
  let rateLimitAttempt = 0;
  /* SINGLE-FLIGHT. `drain` awaits a fetch and then a paced `sleep`, so without
     this a second call walks straight into the same `while` loop, splices its
     own batch, and fires alongside the first — N credentialed requests to X with
     none of the spacing this module exists to impose (ADR-0014). The caller
     drains on every intercept, and a page load is many intercepts. */
  let draining: Promise<void> | null = null;

  return {
    get pending() {
      return waiting.length;
    },

    enqueue(sourceIds, kind = 'article') {
      for (const id of sourceIds) {
        const key = `${kind}:${id}`;
        if (!id || seen.has(key)) continue;
        seen.add(key);
        waiting.push({ id, kind });
      }
    },

    drain() {
      // Join the run already in flight rather than starting a second one.
      draining ??= run().finally(() => {
        draining = null;
      });
      return draining;
    },
  };

  async function run(): Promise<void> {
      if (halted) return;

      while (waiting.length > 0) {
        if (!deps.canRun()) return; // the tab is busy; the queue keeps its place

        /* One kind at a time, and only as many as that kind batches. A thread
           is one conversation per request, so its "batch" is one. */
        const kind = waiting[0]!.kind;
        /* THE OPERATION DECIDES THE TEMPLATE, because the query id is part of
           the operation's own URL. No template for it yet means this kind
           cannot be asked at all — so the queue KEEPS it and returns, rather
           than sending a request that is guaranteed to miss and burning the id
           in `seen` forever. */
        const operation =
          kind === 'thread' ? X_OPERATIONS.tweetDetail : X_OPERATIONS.tweetResultsByRestIds;
        const template = deps.template(operation);
        if (!template) return;

        const size = kind === 'thread' ? 1 : ARTICLE_BATCH_SIZE;
        let count = 0;
        while (count < size && waiting[count]?.kind === kind) count += 1;
        const batch = waiting.splice(0, count);
        const ids = batch.map((entry) => entry.id);
        const url =
          kind === 'thread'
            ? conversationFetchUrl(template.url, ids[0]!)
            : articleFetchUrl(template.url, ids);
        const { status, body } = await deps.fetchBatch(url, ids);

        const signal = classifyResponse(status, body);
        if (signal === 'signed_out' || signal === 'challenge') {
          halted = true;
          // The ids go back so a later session can still get them, but `seen`
          // keeps them from being queued twice over.
          waiting.unshift(...batch);
          return;
        }
        if (signal === 'rate_limited') {
          waiting.unshift(...batch);
          await deps.sleep(nextBackoffMs(rateLimitAttempt));
          rateLimitAttempt += 1;
          return; // end this run; the next drain picks the batch back up
        }

        rateLimitAttempt = 0;
        /* Both handed back RAW (ADR-0061): the app parses them — the Article
           bodies onto their saves, the conversation into the author's chain. */
        if (kind === 'thread') {
          /* A REFUSED ASK IS NOT AN ANSWER. Let it be asked again — `seen` is
             what stops a second request, and holding it after a response we
             could not read at all strands the save for the rest of the
             session with no chain and no way to get one. */
          if (deps.onConversation?.(ids[0]!, body) === false) seen.delete(`thread:${ids[0]!}`);
        } else if (body && typeof body === 'object') {
          deps.onArticles(body);
        }

      if (waiting.length > 0) await deps.sleep(ARTICLE_PACE_MS);
    }
  }
}
