// The RawBookmark wire contract — zod schemas are the single source of truth;
// every exported TS type is derived from them via `z.infer` (ADR-0029).
//
// Shape rules (ADR-0029):
//   - One flat, optional-heavy object (NOT a per-platform discriminated union).
//   - camelCase on the wire (TS -> TS); the desktop maps to snake_case columns.
//   - `platform` is a CLOSED enum — an unknown value HARD-rejects (cannot be
//     stripped), because without that platform's media allowlist the desktop
//     can't process it anyway.
//   - Unknown *fields* are STRIPPED (zod's default object behavior) for lenient
//     forward-compat: a newer extension talking to an older desktop just loses
//     the extras rather than failing the item.
//   - No `kind` (the desktop derives it) and no passthrough `raw` blob.
//   - Typed nested fields are added deliberately, one at a time, when a shape
//     cannot be expressed flatly: `quoted` (ADR-0029), `folder` (ADR-0037),
//     then `article` and `links` (ADR-0053).

import { z } from 'zod';

/**
 * Platforms with an extension SourceAdapter. Closed (ADR-0029). `instagram` is
 * accepted by the desktop always, but the extension only ships its capture
 * scripts in a build made with `SIRAF_INSTAGRAM=1` (ADR-0054); `pinterest` is
 * likewise behind a default-off switch (ADR-0055).
 */
export const platformSchema = z.enum(['x', 'chrome', 'instagram', 'pinterest']);
export type Platform = z.infer<typeof platformSchema>;

/** A single piece of attached media. */
export const mediaSchema = z.object({
  url: z.string(),
  type: z.enum(['image', 'video', 'gif']),
  width: z.number().optional(),
  height: z.number().optional(),
  altText: z.string().optional(),
  posterUrl: z.string().optional(),
});
export type Media = z.infer<typeof mediaSchema>;

/** The captured post author. */
export const authorSchema = z.object({
  handle: z.string(),
  displayName: z.string().optional(),
  avatarUrl: z.string().optional(),
});
export type Author = z.infer<typeof authorSchema>;

/**
 * A link found in a post's text, with X's shortener resolved (ADR-0053).
 *
 * X sends every outbound URL as a `t.co` shortener in the post text and the
 * real destination alongside it in `entities.urls`. Reading only the text
 * leaves a library full of shorteners that cannot be read, searched or
 * deduplicated, so the expansion is carried explicitly.
 *
 * Both halves are required: an entry with no target is the shortener we
 * already have in the text, and carrying it would be pure noise.
 */
export const linkSchema = z.object({
  /** The `t.co` shortener as it appears in the post text. */
  url: z.string(),
  /** Where it actually goes. */
  expandedUrl: z.string(),
  /** X's own truncated-for-display form, when it sent one. */
  displayUrl: z.string().optional(),
});
export type Link = z.infer<typeof linkSchema>;

/**
 * An X Article — a long-form document written on X (ADR-0053).
 *
 * The STUB (`title`, `previewText`, `coverMedia`) rides along in the
 * intercepted traffic on every saved Article: X's own client requests
 * `articles_preview_enabled: true`, so it has always been arriving and was
 * simply discarded.
 *
 * The BODY does not. It is fetched separately and batched by the extension
 * (`TweetResultsByRestIds` with the article field toggles), so both body
 * fields are optional and arrive on a later pass than the stub.
 *
 * Both body formats are kept because they serve different readers:
 * `plainText` lands in `bookmarks.text`, where the FTS triggers and the text
 * embedding already read it; `richContentState` keeps the headings, formatting
 * and inline media the reading view needs. One fetch returns both.
 */
export const articleSchema = z.object({
  /** X's own article id — distinct from the `sourceId` of the post carrying it. */
  articleId: z.string(),
  title: z.string().optional(),
  previewText: z.string().optional(),
  coverMedia: mediaSchema.optional(),
  /** The body as flat text. Absent until the extension's fetch lands. */
  plainText: z.string().optional(),
  /**
   * The body as X's rich content state (Draft.js-shaped). Display-only and
   * deliberately unvalidated beyond "an object" — this contract does not own
   * X's document format, and over-validating it would turn an upstream tweak
   * to their editor into a hard rejection of the whole save.
   */
  richContentState: z.record(z.string(), z.unknown()).optional(),
});
export type Article = z.infer<typeof articleSchema>;

/**
 * ONE POST IN A THREAD (ADR-0053 amendment).
 *
 * A thread is one piece of writing split across posts, so a saved part carries
 * the parts around it rather than pointing at them: content-only, like a quoted
 * post, and for the same reason — the reader saved ONE tweet, and the rest is
 * context for reading it, not more things in their library.
 *
 * No `isSaved` flag. Which part the reader actually saved is the one whose
 * `sourceId` matches the bookmark's, and a second place to say so is a second
 * place to get it wrong.
 */
export const threadPartSchema = z.object({
  sourceId: z.string(),
  url: z.string().optional(),
  text: z.string().optional(),
  media: z.array(mediaSchema).optional(),
  createdAt: z.string().optional(),
});
export type ThreadPart = z.infer<typeof threadPartSchema>;

/**
 * THE THREAD A SAVED POST BELONGS TO.
 *
 * `parts` is in reading order, first post first — which is the order the author
 * wrote them and the only order a thread makes sense in.
 *
 * Present only when the save is a CONTINUATION of its author's own thread. That
 * is the one case a single tweet can prove: `in_reply_to_screen_name` equal to
 * its own handle. A saved FIRST post looks exactly like a standalone one — the
 * continuations are somewhere X has not sent — so it carries no thread, and
 * finding out would mean fetching a conversation for every save in the library.
 */
export const threadSchema = z.object({
  /** X's `conversation_id_str` — the whole chain's identity. */
  conversationId: z.string(),
  parts: z.array(threadPartSchema),
});
export type Thread = z.infer<typeof threadSchema>;

/**
 * A quoted post that rides along with a bookmark (PRD user story 8; ADR-0019).
 * When a bookmarked post quotes another, we capture the quoted POST so context
 * isn't lost — the reference *edge* (`references`, kind = quote) is built later
 * (S14), so this is content-only, not a relationship yet.
 *
 * Deliberately a BOUNDED, non-recursive subset of RawBookmark (no nested
 * `quoted`, no `savedAt`): X exposes exactly one `quoted_status_result` level
 * for display, so one level is all we capture. This stays within ADR-0029's
 * "one flat, optional-heavy object" spirit — a single optional nested post, not
 * a discriminated union or a passthrough `raw` blob.
 */
export const quotedPostSchema = z.object({
  sourceId: z.string(),
  url: z.string().optional(),
  text: z.string().optional(),
  /** The untrimmed original, when it differs — see `RawBookmark.fullText`. */
  fullText: z.string().optional(),
  author: authorSchema.optional(),
  media: z.array(mediaSchema).optional(),
  createdAt: z.string().optional(),
  // A quoted post has its own t.co links to expand (ADR-0053). Still no nested
  // `quoted` and no `article`: X's client requests
  // `responsive_web_nested_quote_preview_enabled: false`, so a quote-of-a-quote
  // is not in the traffic, and a quoted Article's body is fetched against the
  // promoted row once it is its own bookmark rather than nested here.
  links: z.array(linkSchema).optional(),
});
export type QuotedPost = z.infer<typeof quotedPostSchema>;

/**
 * The canonical, platform-agnostic object a SourceAdapter emits for one saved
 * item. Required `platform` + `sourceId` power `UNIQUE(platform, source_id)`
 * identity dedup; everything else is best-effort optional.
 */
export const rawBookmarkSchema = z.object({
  platform: platformSchema,
  sourceId: z.string(),
  url: z.string().optional(),
  title: z.string().optional(),
  text: z.string().optional(),
  /**
   * WHAT THE PLATFORM SENT, before the visible span was taken out of it
   * (ADR-0053). Present only when the two differ, which is most X posts.
   *
   * `text` is what the reader saw and is the one every surface renders and
   * every index reads. This is the receipt: X puts the handles of everyone
   * being replied to in FRONT of a reply and appends its own `t.co` for
   * attached media on the END, and `display_text_range` — which exists only in
   * the GraphQL response and is gone by the time anything is stored — says
   * where the post really is.
   *
   * Kept because trimming is the one operation here that DELETES someone's
   * words, and a wrong range would otherwise be unrecoverable. Nothing reads
   * it; it is there so the decision can be audited and undone.
   */
  fullText: z.string().optional(),
  author: authorSchema.optional(),
  /**
   * A WEB PAGE'S AUTHOR, as a plain name (review 2026-12-15): what the page's own
   * metadata says (`extractPageAuthor` in `@siraf/adapters/page`). A social post's
   * author is `author`, with its handle; a page has no handle, so this is a
   * separate, optional field. The desktop stores it in the same `author` column
   * only when `author` is absent. Never a site name or a domain.
   */
  pageAuthor: z.string().optional(),
  media: z.array(mediaSchema).optional(),
  // UTC ISO-8601, best-effort. Kept as plain strings (not `.datetime()`):
  // ADR-0029 marks these best-effort (`savedAt` is approximate on X), so we do
  // not over-validate a timestamp into a hard rejection.
  createdAt: z.string().optional(),
  savedAt: z.string().optional(),
  // The immediate Chrome parent-folder name (structural containers stripped),
  // carried as raw data for the desktop to derive a Folder Tag. Chrome-only
  // populated; second explicit typed field after `quoted` (ADR-0029 amendment /
  // ADR-0037). No PROTOCOL_VERSION bump — v1 unshipped.
  folder: z.string().optional(),
  // The quoted post (content only). Optional + bounded; see quotedPostSchema.
  quoted: quotedPostSchema.optional(),
  // An X Article carried by this post (ADR-0053). Present on the save that IS
  // an article; the desktop derives `kind = 'article'` from it.
  article: articleSchema.optional(),
  // Outbound links with X's t.co shortener resolved (ADR-0053).
  links: z.array(linkSchema).optional(),
  // The thread this post continues, in reading order (ADR-0053 amendment).
  thread: threadSchema.optional(),
});
export type RawBookmark = z.infer<typeof rawBookmarkSchema>;

/**
 * A single validation problem, as surfaced to callers. Aliased to zod's
 * (non-deprecated) core issue type so the public API stays `ZodIssue[]` without
 * importing the deprecated `ZodIssue` symbol.
 */
export type ZodIssue = z.core.$ZodIssue;
