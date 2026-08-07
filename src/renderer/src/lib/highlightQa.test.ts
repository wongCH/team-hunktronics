import { describe, it, expect } from 'vitest';
import { splitHighlights } from './highlight';

/**
 * QA coverage for US-403 highlight rendering beyond the feature suite: astral characters,
 * hostile range values, unsorted and nested ranges, and full-string matches. The invariant
 * under test is total losslessness — concatenating every segment must reproduce the input
 * exactly, because the renderer prints these segments verbatim as React text nodes.
 */

const lossless = (text: string, ranges: Parameters<typeof splitHighlights>[1]): string =>
  splitHighlights(text, ranges)
    .map((segment) => segment.text)
    .join('');

describe('splitHighlights — hostile inputs (US-403)', () => {
  it('handles an empty string with a range pointing past its end', () => {
    expect(splitHighlights('', [{ start: 0, length: 5 }])).toEqual([]);
  });

  it('ignores NaN and Infinity offsets without losing text', () => {
    const text = 'search results';
    expect(
      lossless(text, [
        { start: Number.NaN, length: 3 },
        { start: 2, length: Number.NaN },
        { start: Number.POSITIVE_INFINITY, length: 4 },
        { start: 0, length: Number.POSITIVE_INFINITY }
      ])
    ).toBe(text);
  });

  it('accepts ranges supplied out of order', () => {
    const segments = splitHighlights('abcdef', [
      { start: 4, length: 2 },
      { start: 0, length: 2 }
    ]);
    expect(segments).toEqual([
      { text: 'ab', match: true },
      { text: 'cd', match: false },
      { text: 'ef', match: true }
    ]);
  });

  it('collapses a range fully nested inside another', () => {
    expect(
      splitHighlights('abcdef', [
        { start: 0, length: 6 },
        { start: 2, length: 2 }
      ])
    ).toEqual([{ text: 'abcdef', match: true }]);
  });

  it('emits a single matched segment when the whole string matches', () => {
    expect(splitHighlights('all of it', [{ start: 0, length: 9 }])).toEqual([
      { text: 'all of it', match: true }
    ]);
  });

  it('keeps adjacent-but-not-overlapping ranges merged into one segment', () => {
    expect(
      splitHighlights('abcd', [
        { start: 0, length: 2 },
        { start: 2, length: 2 }
      ])
    ).toEqual([{ text: 'abcd', match: true }]);
  });

  it('never splits inside an emoji when offsets come from findMatches', () => {
    const text = 'ship 🚀 now';
    // '🚀' occupies two UTF-16 code units starting at index 5.
    expect(splitHighlights(text, [{ start: 5, length: 2 }])).toEqual([
      { text: 'ship ', match: false },
      { text: '🚀', match: true },
      { text: ' now', match: false }
    ]);
  });

  it('stays lossless for a large randomised set of overlapping ranges', () => {
    const text = 'lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod';
    let seed = 42;
    const next = (max: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % max;
    };
    for (let round = 0; round < 200; round += 1) {
      const ranges = Array.from({ length: 6 }, () => ({
        start: next(text.length + 10) - 5,
        length: next(20) - 5
      }));
      expect(lossless(text, ranges)).toBe(text);
    }
  });

  it('returns inert segments for markup-shaped and template-shaped content', () => {
    for (const payload of [
      '<script>alert(1)</script>',
      '</mark><img src=x onerror=alert(1)>',
      '${constructor.constructor("alert(1)")()}',
      '&lt;b&gt;&amp;'
    ]) {
      const segments = splitHighlights(payload, [{ start: 0, length: payload.length }]);
      expect(segments).toEqual([{ text: payload, match: true }]);
      // The renderer places `text` in a React text node, so it is escaped on render.
      expect(typeof segments[0].text).toBe('string');
    }
  });
});
