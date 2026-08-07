import { describe, it, expect } from 'vitest';
import { MAX_SEARCH_QUERY_LENGTH } from '@shared/types';
import {
  buildExcerpt,
  findMatches,
  globPattern,
  normalizeQuery,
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
      highlights: [{ start: 12, length: 4 }]
    });
  });

  it('handles an empty message body without throwing', () => {
    expect(toSearchMatch(0, 'user', '', 'plan')).toEqual({
      seq: 0,
      role: 'user',
      excerpt: '',
      highlights: []
    });
  });
});
