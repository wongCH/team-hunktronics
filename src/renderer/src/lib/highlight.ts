import type { SearchHighlight } from '@shared/types';

export interface HighlightSegment {
  text: string;
  match: boolean;
}

/**
 * Splits text into alternating plain and matched segments so search results can be
 * highlighted without interpreting the query as markup (US-403). Offsets are clamped and
 * overlapping ranges are merged, so a malformed range can never drop or duplicate text.
 */
export function splitHighlights(text: string, highlights: SearchHighlight[]): HighlightSegment[] {
  const ranges = highlights
    .map((range) => ({
      start: Math.max(0, Math.min(Math.trunc(range.start), text.length)),
      end: Math.max(0, Math.min(Math.trunc(range.start + range.length), text.length))
    }))
    .filter((range) => range.end > range.start)
    .sort((a, b) => a.start - b.start);

  const merged: Array<{ start: number; end: number }> = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }

  const segments: HighlightSegment[] = [];
  let cursor = 0;
  for (const range of merged) {
    if (range.start > cursor)
      segments.push({ text: text.slice(cursor, range.start), match: false });
    segments.push({ text: text.slice(range.start, range.end), match: true });
    cursor = range.end;
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), match: false });
  return segments;
}
