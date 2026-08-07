import { describe, it, expect } from 'vitest';
import { splitHighlights } from './highlight';

/**
 * Backlog coverage: US-403 "matches highlighted in results". The renderer receives plain
 * text segments and never HTML, so a match can never inject markup into the sidebar.
 */

describe('splitHighlights (US-403)', () => {
  it('splits text into plain and matched segments in source order', () => {
    expect(splitHighlights('the rollout plan', [{ start: 12, length: 4 }])).toEqual([
      { text: 'the rollout ', match: false },
      { text: 'plan', match: true }
    ]);
  });

  it('returns the whole string as one plain segment when nothing matched', () => {
    expect(splitHighlights('the rollout plan', [])).toEqual([
      { text: 'the rollout plan', match: false }
    ]);
  });

  it('handles a match at the very start and end', () => {
    expect(splitHighlights('abc', [{ start: 0, length: 3 }])).toEqual([
      { text: 'abc', match: true }
    ]);
  });

  it('merges overlapping and adjacent ranges without duplicating text', () => {
    const segments = splitHighlights('abcdef', [
      { start: 0, length: 3 },
      { start: 2, length: 2 },
      { start: 4, length: 1 }
    ]);
    expect(segments.map((s) => s.text).join('')).toBe('abcdef');
    expect(segments).toEqual([
      { text: 'abcde', match: true },
      { text: 'f', match: false }
    ]);
  });

  it('clamps out-of-range, negative and fractional offsets', () => {
    const segments = splitHighlights('abc', [
      { start: -5, length: 2 },
      { start: 1.6, length: 0.4 },
      { start: 99, length: 10 }
    ]);
    expect(segments.map((s) => s.text).join('')).toBe('abc');
  });

  it('drops zero-length and inverted ranges', () => {
    expect(splitHighlights('abc', [{ start: 1, length: 0 }])).toEqual([
      { text: 'abc', match: false }
    ]);
    expect(splitHighlights('abc', [{ start: 2, length: -2 }])).toEqual([
      { text: 'abc', match: false }
    ]);
  });

  it('never loses or reorders characters for any range set', () => {
    const text = 'search results must stay lossless';
    const ranges = [
      { start: 0, length: 6 },
      { start: 7, length: 7 },
      { start: 3, length: 20 }
    ];
    expect(
      splitHighlights(text, ranges)
        .map((segment) => segment.text)
        .join('')
    ).toBe(text);
  });

  it('keeps markup-shaped matches as inert text, not HTML', () => {
    const text = 'a <img src=x onerror=alert(1)> b';
    const segments = splitHighlights(text, [{ start: 2, length: 28 }]);
    expect(segments.map((s) => s.text).join('')).toBe(text);
    expect(segments[1]).toEqual({ text: '<img src=x onerror=alert(1)>', match: true });
  });
});
