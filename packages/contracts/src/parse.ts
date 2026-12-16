// Total, never-throwing parse helpers over the RawBookmark schema (ADR-0029).

import { rawBookmarkSchema } from './schema';
import type { RawBookmark, ZodIssue } from './schema';

/** Result of validating a single candidate bookmark. Never thrown — always returned. */
export type ParseResult =
  | { ok: true; value: RawBookmark }
  | { ok: false; issues: ZodIssue[] };

/** One failed item inside a batch, tagged with its original position. */
export interface BatchItemError {
  index: number;
  issues: ZodIssue[];
}

/** Outcome of a per-item batch parse: the survivors and the (indexed) failures. */
export interface BatchResult {
  valid: RawBookmark[];
  errors: BatchItemError[];
}

/**
 * Validate one candidate against the RawBookmark contract. Never throws — uses
 * zod's `safeParse` and returns a tagged result. Unknown fields are stripped;
 * an unknown `platform` (or a missing required field) yields `ok: false`.
 */
export function parseRawBookmark(input: unknown): ParseResult {
  const result = rawBookmarkSchema.safeParse(input);
  if (result.success) {
    return { ok: true, value: result.data };
  }
  return { ok: false, issues: result.error.issues };
}

/**
 * Parse a batch per-item and totally: one malformed item is skipped-and-collected,
 * never aborting the whole batch (a 5,000-item backfill survives one bad tweet).
 * Failures keep their original `index`.
 */
export function parseBatch(items: unknown[]): BatchResult {
  const valid: RawBookmark[] = [];
  const errors: BatchItemError[] = [];

  for (let index = 0; index < items.length; index++) {
    const result = rawBookmarkSchema.safeParse(items[index]);
    if (result.success) {
      valid.push(result.data);
    } else {
      errors.push({ index, issues: result.error.issues });
    }
  }

  return { valid, errors };
}
