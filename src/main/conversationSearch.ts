import type { ConversationSearchMatch, SearchHighlight } from '@shared/types';
import { MAX_SEARCH_QUERY_LENGTH } from '@shared/types';
import { redact } from './mcpService';

/** Characters around a match kept in an excerpt, on each side. */
const EXCERPT_RADIUS = 90;
/** Highlights returned per excerpt; more than this is noise in a sidebar row. */
const MAX_HIGHLIGHTS = 8;
/**
 * Terms one query may carry (US-407). The query is already capped at 200 characters, but a
 * paste of 100 single-letter words would still expand into 100 correlated SQL subqueries.
 * Beyond this the extra words are dropped, which only ever broadens the result set.
 */
export const MAX_SEARCH_TERMS = 8;

/**
 * A term set a search must satisfy. Passing a bare string keeps the original single-term,
 * literal-substring behaviour for callers and tests that do not need term semantics.
 */
export type SearchTerms = string | readonly string[];

function asTerms(query: SearchTerms): string[] {
  return (typeof query === 'string' ? [query] : [...query]).filter((term) => term.length > 0);
}

/**
 * Splits a normalised query into the literal terms a conversation must contain (US-407).
 *
 * Rules, in order:
 * - `"..."` is one term, so a quoted phrase still searches for the exact phrase.
 * - Everything else splits on whitespace, so a multi-term query matches a conversation
 *   whose terms appear in any order and in any message.
 * - A stray quote is stripped from a bare word rather than searched for, so an unbalanced
 *   quote degrades to ordinary term search instead of matching nothing.
 *
 * The regexes here are fixed literals applied TO the user's text; no pattern is ever
 * compiled FROM it, so a metacharacter-laden query stays inert (NFR-PRV-01).
 */
export function parseSearchTerms(query: string): string[] {
  const terms: string[] = [];
  const push = (value: string): void => {
    const term = value.trim();
    if (term && !terms.includes(term)) terms.push(term);
  };

  const bare = query.replace(/"([^"]*)"/g, (_match, phrase: string) => {
    push(phrase);
    return ' ';
  });
  for (const word of bare.split(/\s+/)) push(word.replace(/"/g, ''));

  return terms.slice(0, MAX_SEARCH_TERMS);
}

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

/**
 * Case-insensitive offsets of every non-overlapping occurrence of the term set in `text`.
 *
 * Matches from different terms are merged in document order and an occurrence overlapping
 * an already-kept one is dropped, so the renderer never receives crossing ranges.
 */
export function findMatches(text: string, query: SearchTerms): SearchHighlight[] {
  const terms = asTerms(query);
  if (!terms.length) return [];
  const haystack = text.toLowerCase();
  const found: SearchHighlight[] = [];
  for (const term of terms) {
    const needle = term.toLowerCase();
    let from = 0;
    // Bounded per term, so one hot term cannot crowd every other term out of the merge.
    for (let taken = 0; taken < MAX_HIGHLIGHTS; taken += 1) {
      const index = haystack.indexOf(needle, from);
      if (index < 0) break;
      found.push({ start: index, length: needle.length });
      from = index + needle.length;
    }
  }

  found.sort((a, b) => a.start - b.start || b.length - a.length);
  const out: SearchHighlight[] = [];
  let end = 0;
  for (const match of found) {
    if (out.length >= MAX_HIGHLIGHTS) break;
    if (match.start < end) continue;
    out.push(match);
    end = match.start + match.length;
  }
  return out;
}

/**
 * Total non-overlapping occurrences of the term set, uncapped.
 *
 * {@link findMatches} stops at {@link MAX_HIGHLIGHTS} because a sidebar row cannot render
 * more, but the redaction signal (US-405) compares the raw and redacted counts — a capped
 * count would report "nothing was redacted" for any hot term.
 */
export function countMatches(text: string, query: SearchTerms): number {
  const haystack = text.toLowerCase();
  let total = 0;
  for (const term of asTerms(query)) {
    const needle = term.toLowerCase();
    let from = 0;
    for (;;) {
      const index = haystack.indexOf(needle, from);
      if (index < 0) break;
      total += 1;
      from = index + needle.length;
    }
  }
  return total;
}

/** Fixed placeholders emitted by {@link redact}; never built from user input. */
const REDACTION_MARKER = /\[(?:jwt )?redacted\]/;

/**
 * True when `query` occurs in `raw` more often than in its redacted form (US-405).
 *
 * Only the boolean travels: the caller never learns where the secret was or what it said.
 */
export function redactionHidMatch(raw: string, redacted: string, query: SearchTerms): boolean {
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
  query: SearchTerms
): { excerpt: string; highlights: SearchHighlight[]; redacted: boolean } {
  // Redact before excerpting so offsets line up with the text the renderer receives and no
  // token-shaped string can leave the main process inside a search result.
  const raw = content.replace(/\s+/g, ' ').trim();
  const flat = redact(content).replace(/\s+/g, ' ').trim();
  const all = findMatches(flat, query);
  const redacted = redactionHidMatch(raw, flat, query);

  const marker = redacted ? REDACTION_MARKER.exec(flat) : null;
  const anchor = all[0] ?? (marker ? { start: marker.index, length: marker[0].length } : undefined);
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
  query: SearchTerms
): ConversationSearchMatch {
  const { excerpt, highlights, redacted } = buildExcerpt(content, query);
  return { seq, role, excerpt, highlights, redacted };
}
