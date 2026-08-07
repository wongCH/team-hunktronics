import { describe, it, expect } from 'vitest';
import { MAX_SEARCH_QUERY_LENGTH, isSearchQueryTruncated } from '@shared/types';
import {
  MAX_SEARCH_TERMS,
  buildExcerpt,
  countMatches,
  findMatches,
  globPattern,
  normalizeQuery,
  parseSearchTerms,
  redactionHidMatch,
  toSearchMatch
} from './conversationSearch';

/**
 * Backlog coverage: US-403 (full-text search across conversations) plus NFR-PRV-01 —
 * the query is treated as literal text, never as a pattern, and excerpts are redacted.
 */

describe('normalizeQuery (US-403)', () => {
  it('trims whitespace and keeps the inner text', () => {
    expect(normalizeQuery('  deploy plan  ')).toBe('deploy plan');
  });

  it('returns an empty string for an empty or whitespace-only query', () => {
    expect(normalizeQuery('')).toBe('');
    expect(normalizeQuery('   ')).toBe('');
  });

  it('rejects non-string input from the IPC boundary', () => {
    expect(normalizeQuery(undefined)).toBe('');
    expect(normalizeQuery(null)).toBe('');
    expect(normalizeQuery(42)).toBe('');
    expect(normalizeQuery({ toString: () => 'evil' })).toBe('');
  });

  it('truncates a pasted value to the documented maximum', () => {
    const long = 'a'.repeat(MAX_SEARCH_QUERY_LENGTH + 500);
    expect(normalizeQuery(long)).toHaveLength(MAX_SEARCH_QUERY_LENGTH);
  });
});

describe('globPattern — wildcard containment and case folding (US-403)', () => {
  it('wraps the term so it matches anywhere in the column', () => {
    expect(globPattern('plan')).toBe('*[pP][lL][aA][nN]*');
  });

  it('carries both case forms of a non-ASCII character so SQL folds like the highlighter', () => {
    expect(globPattern('é')).toBe('*[éÉ]*');
  });

  it('escapes glob wildcards so they match literally', () => {
    expect(globPattern('100%')).toBe('*100%*');
    expect(globPattern('a*b')).toBe('*[aA][*][bB]*');
    expect(globPattern('a?b')).toBe('*[aA][?][bB]*');
    expect(globPattern('[abc]')).toBe('*[[][aA][bB][cC]]*');
  });
});

describe('findMatches — literal, case-insensitive matching (US-403)', () => {
  it('finds every non-overlapping occurrence', () => {
    expect(findMatches('plan the plan', 'plan')).toEqual([
      { start: 0, length: 4 },
      { start: 9, length: 4 }
    ]);
  });

  it('is case-insensitive in both directions', () => {
    expect(findMatches('Deploy The Service', 'deploy')).toEqual([{ start: 0, length: 6 }]);
    expect(findMatches('deploy the service', 'DEPLOY')).toEqual([{ start: 0, length: 6 }]);
  });

  it('returns nothing for an empty query or a term that is absent', () => {
    expect(findMatches('anything', '')).toEqual([]);
    expect(findMatches('anything', 'missing')).toEqual([]);
  });

  it('treats regex metacharacters as literal text, never as a pattern', () => {
    // `.*` would match everything if the query were compiled as a regex.
    expect(findMatches('plain text with no dots', '.*')).toEqual([]);
    expect(findMatches('cost is 5.00 dollars', '5.00')).toEqual([{ start: 8, length: 4 }]);
    expect(findMatches('cost is 5900 dollars', '5.00')).toEqual([]);
  });

  it('does not throw on an unbalanced or catastrophic regex-shaped query', () => {
    for (const evil of ['(', '[a-', '\\', '(a+)+$', '*', '?', '^$']) {
      expect(() => findMatches('some stored content', evil)).not.toThrow();
    }
    expect(findMatches('a literal ( paren', '(')).toEqual([{ start: 10, length: 1 }]);
  });

  it('caps the number of highlights returned for a hot term', () => {
    expect(findMatches('ab'.repeat(100), 'a').length).toBeLessThanOrEqual(8);
  });
});

describe('buildExcerpt (US-403)', () => {
  it('collapses whitespace and keeps highlight offsets aligned to the excerpt', () => {
    const { excerpt, highlights } = buildExcerpt('the\n\n  rollout   plan  ', 'plan');
    expect(excerpt).toBe('the rollout plan');
    expect(highlights).toEqual([{ start: 12, length: 4 }]);
    expect(excerpt.slice(12, 16)).toBe('plan');
  });

  it('centres a long body on the first match and ellipsises both ends', () => {
    const body = `${'x'.repeat(400)} needle ${'y'.repeat(400)}`;
    const { excerpt, highlights } = buildExcerpt(body, 'needle');
    expect(excerpt.startsWith('…')).toBe(true);
    expect(excerpt.endsWith('…')).toBe(true);
    expect(highlights).toHaveLength(1);
    expect(excerpt.slice(highlights[0].start, highlights[0].start + highlights[0].length)).toBe(
      'needle'
    );
  });

  it('returns a bounded excerpt with no highlights when nothing matches', () => {
    const { excerpt, highlights } = buildExcerpt('nothing relevant here', 'absent');
    expect(excerpt).toBe('nothing relevant here');
    expect(highlights).toEqual([]);
  });

  it('redacts token-shaped strings before they reach the renderer', () => {
    const { excerpt } = buildExcerpt('use Bearer sk-abcdef1234567890 for the call', 'call');
    expect(excerpt).not.toContain('sk-abcdef1234567890');
    expect(excerpt).toContain('[redacted]');
  });
});

describe('toSearchMatch (US-403)', () => {
  it('carries the message position and role through unchanged', () => {
    expect(toSearchMatch(7, 'assistant', 'the rollout plan', 'plan')).toEqual({
      seq: 7,
      role: 'assistant',
      excerpt: 'the rollout plan',
      highlights: [{ start: 12, length: 4 }],
      redacted: false
    });
  });

  it('handles an empty message body without throwing', () => {
    expect(toSearchMatch(0, 'user', '', 'plan')).toEqual({
      seq: 0,
      role: 'user',
      excerpt: '',
      highlights: [],
      redacted: false
    });
  });

  it('flags a hit whose only occurrence was redacted (US-405)', () => {
    const match = toSearchMatch(2, 'user', 'api_key: sk-supersecretvalue999', 'supersecret');
    expect(match.redacted).toBe(true);
    expect(match.highlights).toEqual([]);
    expect(match.excerpt).not.toContain('supersecret');
  });
});

/**
 * US-405 — a hit whose matched text was redacted must say so instead of rendering an
 * excerpt with no visible highlight, and the redacted value must never leave the process.
 */
describe('countMatches (US-405)', () => {
  it('counts every occurrence without the highlight cap', () => {
    expect(countMatches('ab'.repeat(100), 'a')).toBe(100);
    expect(findMatches('ab'.repeat(100), 'a')).toHaveLength(8);
  });

  it('returns zero for an empty query or an absent term', () => {
    expect(countMatches('anything', '')).toBe(0);
    expect(countMatches('anything', 'missing')).toBe(0);
  });
});

describe('redactionHidMatch (US-405)', () => {
  it('is true when redaction removed occurrences', () => {
    expect(redactionHidMatch('token abc123', 'token [redacted]', 'abc')).toBe(true);
  });

  it('is false when the visible text keeps every occurrence', () => {
    expect(redactionHidMatch('the plan', 'the plan', 'plan')).toBe(false);
  });

  it('is false when neither form contains the term', () => {
    expect(redactionHidMatch('token abc123', 'token [redacted]', 'zzz')).toBe(false);
  });
});

describe('buildExcerpt — redaction signal (US-405)', () => {
  it('flags the hit and reveals no part of the redacted value', () => {
    const secret = 'sk-abcdef1234567890';
    const result = buildExcerpt(`the api_key: ${secret} is stored`, 'abcdef');
    expect(result.redacted).toBe(true);
    expect(result.highlights).toEqual([]);
    expect(result.excerpt).not.toContain(secret);
    expect(result.excerpt).not.toContain('abcdef');
    expect(result.excerpt).toContain('[redacted]');
  });

  it('centres the excerpt on the redaction placeholder instead of the start of the body', () => {
    const body = `${'x'.repeat(400)} Bearer sk-hiddenvalue000 ${'y'.repeat(400)}`;
    const result = buildExcerpt(body, 'hiddenvalue');
    expect(result.redacted).toBe(true);
    expect(result.excerpt).toContain('[redacted]');
    expect(result.excerpt.startsWith('…')).toBe(true);
  });

  it('flags a partially redacted body while still highlighting the visible occurrence', () => {
    const result = buildExcerpt('the plan uses api_key: plan-secret-plan999 today', 'plan');
    expect(result.redacted).toBe(true);
    expect(result.highlights.length).toBeGreaterThan(0);
    expect(result.excerpt).not.toContain('plan-secret-plan999');
  });

  it('does not flag an ordinary hit', () => {
    expect(buildExcerpt('the rollout plan', 'plan').redacted).toBe(false);
  });

  it('does not flag a body that merely contains the word redacted', () => {
    expect(buildExcerpt('this section was [redacted] earlier', 'section').redacted).toBe(false);
  });
});

/**
 * US-406 — the renderer and the main process must agree on when the query was shortened.
 */
describe('isSearchQueryTruncated (US-406)', () => {
  it('is false for a query at or below the maximum', () => {
    expect(isSearchQueryTruncated('short')).toBe(false);
    expect(isSearchQueryTruncated('a'.repeat(MAX_SEARCH_QUERY_LENGTH))).toBe(false);
  });

  it('is true exactly when normalizeQuery would shorten the value', () => {
    const long = 'a'.repeat(MAX_SEARCH_QUERY_LENGTH + 1);
    expect(isSearchQueryTruncated(long)).toBe(true);
    expect(normalizeQuery(long)).toHaveLength(MAX_SEARCH_QUERY_LENGTH);
  });

  it('ignores surrounding whitespace, matching the trim-then-cap rule', () => {
    const padded = `   ${'a'.repeat(MAX_SEARCH_QUERY_LENGTH)}   `;
    expect(isSearchQueryTruncated(padded)).toBe(false);
    expect(normalizeQuery(padded)).toHaveLength(MAX_SEARCH_QUERY_LENGTH);
  });
});

/**
 * US-407 — term and cross-message search. The query becomes a set of literal terms; it is
 * still never compiled as a pattern, and the redaction/truncation signals are unchanged.
 */
describe('parseSearchTerms (US-407)', () => {
  it('splits an unquoted query into one term per word', () => {
    expect(parseSearchTerms('roll deployment')).toEqual(['roll', 'deployment']);
    expect(parseSearchTerms('  roll   the   deployment ')).toEqual(['roll', 'the', 'deployment']);
  });

  it('keeps a single word as a single literal term', () => {
    expect(parseSearchTerms('deployment')).toEqual(['deployment']);
  });

  it('keeps a quoted value as one exact phrase', () => {
    expect(parseSearchTerms('"out the deployment"')).toEqual(['out the deployment']);
    expect(parseSearchTerms('"roll out" tomorrow')).toEqual(['roll out', 'tomorrow']);
    expect(parseSearchTerms('"a b" "c d"')).toEqual(['a b', 'c d']);
  });

  it('degrades an unbalanced quote to ordinary term search', () => {
    expect(parseSearchTerms('"roll deployment')).toEqual(['roll', 'deployment']);
    expect(parseSearchTerms('"')).toEqual([]);
  });

  it('returns nothing for an empty or whitespace-only query', () => {
    expect(parseSearchTerms('')).toEqual([]);
    expect(parseSearchTerms('   ')).toEqual([]);
    expect(parseSearchTerms('""')).toEqual([]);
  });

  it('de-duplicates repeated terms', () => {
    expect(parseSearchTerms('plan plan plan')).toEqual(['plan']);
  });

  it('bounds a pasted paragraph to the documented term ceiling', () => {
    const words = Array.from({ length: 40 }, (_, index) => `w${index}`).join(' ');
    expect(parseSearchTerms(words)).toHaveLength(MAX_SEARCH_TERMS);
  });

  it('treats regex and glob metacharacters as ordinary term text', () => {
    expect(parseSearchTerms('.* (a+)+$')).toEqual(['.*', '(a+)+$']);
    expect(parseSearchTerms('[a- \\')).toEqual(['[a-', '\\']);
  });
});

describe('findMatches — term sets (US-407)', () => {
  it('highlights every term wherever it appears, in document order', () => {
    expect(findMatches('the rollout plan is ready', ['plan', 'rollout'])).toEqual([
      { start: 4, length: 7 },
      { start: 12, length: 4 }
    ]);
  });

  it('drops an occurrence overlapping one already kept', () => {
    // `the plan` and `plan` both start inside the same run of text.
    expect(findMatches('the plan', ['the plan', 'plan'])).toEqual([{ start: 0, length: 8 }]);
  });

  it('stays within the highlight cap for many hot terms', () => {
    expect(findMatches('abc'.repeat(200), ['a', 'b', 'c']).length).toBeLessThanOrEqual(8);
  });

  it('returns nothing for an empty term set', () => {
    expect(findMatches('anything', [])).toEqual([]);
  });
});

describe('countMatches and the redaction signal with term sets (US-405 + US-407)', () => {
  it('counts occurrences of every term', () => {
    expect(countMatches('plan the plan and the rollout', ['plan', 'rollout'])).toBe(3);
  });

  it('still flags a term whose only occurrence was redacted', () => {
    expect(
      redactionHidMatch('the plan uses sk-supersecret999', 'the plan uses [redacted]', [
        'plan',
        'supersecret'
      ])
    ).toBe(true);
  });

  it('does not flag a term set that survives redaction intact', () => {
    expect(redactionHidMatch('the plan rollout', 'the plan rollout', ['plan', 'rollout'])).toBe(
      false
    );
  });

  it('keeps the redacted value out of a multi-term excerpt', () => {
    const match = toSearchMatch(1, 'user', 'the plan api_key: sk-supersecretvalue999', [
      'plan',
      'supersecret'
    ]);
    expect(match.redacted).toBe(true);
    expect(match.excerpt).not.toContain('supersecret');
    expect(match.excerpt).toContain('[redacted]');
    // The visible term is still highlighted.
    expect(match.highlights).toEqual([{ start: 4, length: 4 }]);
  });
});
