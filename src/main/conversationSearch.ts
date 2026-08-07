import type { ConversationSearchMatch, SearchHighlight } from '@shared/types';
import { MAX_SEARCH_QUERY_LENGTH } from '@shared/types';
import { redact } from './mcpService';

/** Characters around a match kept in an excerpt, on each side. */
const EXCERPT_RADIUS = 90;
/** Highlights returned per excerpt; more than this is noise in a sidebar row. */
const MAX_HIGHLIGHTS = 8;

/**
 * Normalises a raw search box value. Search is entirely local (US-403): the query never
 * leaves the main process, and an over-long value is truncated rather than rejected so a
 * stray paste cannot build a pathological SQL pattern.
 */
export function normalizeQuery(input: unknown): string {
  return typeof input === 'string' ? input.trim().slice(0, MAX_SEARCH_QUERY_LENGTH) : '';
}

/**
 * Builds a containment pattern for SQLite's `GLOB` operator.
 *
 * `LIKE` is unusable here: SQLite's built-in case folding is ASCII-only, so `CAFÉ` would
 * never reach a row storing `café` even though {@link findMatches} — which folds with
 * `toLowerCase()` — happily highlights it. `GLOB` is case-sensitive for every character,
 * which lets us do the folding ourselves: each cased character becomes a two-member
 * character class holding both of its forms, so SQL and JS agree on exactly one rule.
 * A full Unicode-aware index is deferred to the FTS work in US-1201.
 *
 * Glob metacharacters in the query (`*`, `?`, `[`) are wrapped in a class so they match
 * literally and a pasted wildcard cannot turn into a scan-everything pattern.
 */
export function globPattern(query: string): string {
  let out = '*';
  for (const char of query) {
    if (char === '*' || char === '?' || char === '[') {
      out += `[${char}]`;
      continue;
    }
    const lower = char.toLowerCase();
    const upper = char.toUpperCase();
    // Skip multi-code-point foldings (`ß` -> `SS`, `İ` -> `i̇`): they cannot be expressed
    // as a character class, and `findMatches` does not fold across lengths either.
    out +=
      lower !== upper && [...lower].length === 1 && [...upper].length === 1
        ? `[${lower}${upper}]`
        : char;
  }
  return `${out}*`;
}

/** Case-insensitive offsets of every non-overlapping occurrence of `query` in `text`. */
export function findMatches(text: string, query: string): SearchHighlight[] {
  if (!query) return [];
  const haystack = text.toLowerCase();
  const needle = query.toLowerCase();
  const out: SearchHighlight[] = [];
  let from = 0;
  while (out.length < MAX_HIGHLIGHTS) {
    const index = haystack.indexOf(needle, from);
    if (index < 0) break;
    out.push({ start: index, length: needle.length });
    from = index + needle.length;
  }
  return out;
}

/**
 * Total non-overlapping occurrences, uncapped.
 *
 * {@link findMatches} stops at {@link MAX_HIGHLIGHTS} because a sidebar row cannot render
 * more, but the redaction signal (US-405) compares the raw and redacted counts — a capped
 * count would report "nothing was redacted" for any hot term.
 */
export function countMatches(text: string, query: string): number {
  if (!query) return 0;
  const haystack = text.toLowerCase();
  const needle = query.toLowerCase();
  let total = 0;
  let from = 0;
  for (;;) {
    const index = haystack.indexOf(needle, from);
    if (index < 0) return total;
    total += 1;
    from = index + needle.length;
  }
}

/** Fixed placeholders emitted by {@link redact}; never built from user input. */
const REDACTION_MARKER = /\[(?:jwt )?redacted\]/;

/**
 * True when `query` occurs in `raw` more often than in its redacted form (US-405).
 *
 * Only the boolean travels: the caller never learns where the secret was or what it said.
 */
export function redactionHidMatch(raw: string, redacted: string, query: string): boolean {
  return countMatches(raw, query) > countMatches(redacted, query);
}

/**
 * Builds a single-line excerpt centred on the first match, with highlight offsets resolved
 * against the returned excerpt (not the source) so the renderer highlights without
 * re-scanning or interpreting the query itself.
 *
 * When redaction removed the only occurrence the excerpt is instead centred on the
 * redaction placeholder and `redacted` is set, so the renderer can label the hit rather
 * than showing an unexplained excerpt with no highlight.
 */
export function buildExcerpt(
  content: string,
  query: string
): { excerpt: string; highlights: SearchHighlight[]; redacted: boolean } {
  // Redact before excerpting so offsets line up with the text the renderer receives and no
  // token-shaped string can leave the main process inside a search result.
  const raw = content.replace(/\s+/g, ' ').trim();
  const flat = redact(content).replace(/\s+/g, ' ').trim();
  const all = findMatches(flat, query);
  const redacted = redactionHidMatch(raw, flat, query);

  const marker = redacted ? REDACTION_MARKER.exec(flat) : null;
  const anchor =
    all[0] ?? (marker ? { start: marker.index, length: marker[0].length } : undefined);
  if (!anchor) return { excerpt: flat.slice(0, EXCERPT_RADIUS * 2), highlights: [], redacted };

  const start = Math.max(0, anchor.start - EXCERPT_RADIUS);
  const end = Math.min(flat.length, anchor.start + anchor.length + EXCERPT_RADIUS);
  const sliced = flat.slice(start, end);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < flat.length ? '…' : '';
  const offset = prefix.length - start;
  return {
    excerpt: `${prefix}${sliced}${suffix}`,
    highlights: all
      .filter((match) => match.start >= start && match.start + match.length <= end)
      .map((match) => ({ start: match.start + offset, length: match.length })),
    redacted
  };
}

export function toSearchMatch(
  seq: number,
  role: ConversationSearchMatch['role'],
  content: string,
  query: string
): ConversationSearchMatch {
  const { excerpt, highlights, redacted } = buildExcerpt(content, query);
  return { seq, role, excerpt, highlights, redacted };
}
