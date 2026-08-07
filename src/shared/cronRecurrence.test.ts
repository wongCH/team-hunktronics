import { describe, expect, it } from 'vitest';
import {
  cronToRecurrence,
  describeCron,
  describeNextOccurrence,
  describeRecurrence,
  formatOccurrence,
  isBuildableCron,
  isValidTimeZone,
  MAX_CRON_LENGTH,
  recurrenceToCron,
  type Recurrence
} from './cronRecurrence';
// Occurrence maths needs cron-parser, which lives in the main process. The daylight-saving
// contract spans both modules, so it is asserted here against the real parser rather than a
// re-implementation that could drift from what the scheduler actually fires.
import { nextScheduleRuns } from '../main/scheduleService';

/**
 * Backlog coverage: US-1601 "Configure recurring schedules without writing cron".
 *
 * The builder is only useful if it is non-destructive, so the central property is the round
 * trip: every expression the presets can represent must survive `cron -> recurrence -> cron`
 * byte-for-byte, and everything else must stay raw and editable instead of being rewritten.
 */

/** Expressions the presets can reproduce exactly. */
const BUILDABLE: ReadonlyArray<[string, Recurrence]> = [
  ['*/15 * * * *', { kind: 'minutes', every: 15 }],
  ['*/30 * * * *', { kind: 'minutes', every: 30 }],
  ['0 * * * *', { kind: 'hourly', minute: 0 }],
  ['45 * * * *', { kind: 'hourly', minute: 45 }],
  ['0 9 * * *', { kind: 'daily', hour: 9, minute: 0 }],
  ['30 23 * * *', { kind: 'daily', hour: 23, minute: 30 }],
  ['0 9 * * 1', { kind: 'weekly', days: [1], hour: 9, minute: 0 }],
  ['15 17 * * 0,3,6', { kind: 'weekly', days: [0, 3, 6], hour: 17, minute: 15 }]
];

/**
 * Expressions the presets deliberately refuse. Each one is a near-miss that a lenient
 * parser would happily round into a preset and thereby change when the job fires.
 */
const UNREPRESENTABLE = [
  '0 9 * * MON-FRI', // named weekdays
  '0 9 * * 1-5', // weekday range
  '0 9 * * 7', // 7 as Sunday
  '0 9 * * */2', // weekday step
  '0 9 * * 3,1', // descending list
  '0 9 * * 1,1', // duplicate day
  '*/20 * * * *', // unsupported step
  '*/15 9 * * *', // step with a fixed hour
  '0 9 1 * *', // day of month
  '0 9 * 3 *', // month
  '0 0 9 * * *', // six fields (seconds column)
  '@daily', // macro
  '0 9 * *', // four fields
  '61 9 * * *', // out of range minute
  '0 24 * * *' // out of range hour
];

describe('recurrence to cron (US-1601)', () => {
  it('emits the expected expression for every preset', () => {
    for (const [cron, recurrence] of BUILDABLE) {
      expect(recurrenceToCron(recurrence)).toBe(cron);
    }
  });

  it('clamps out-of-range preset values instead of emitting invalid cron', () => {
    expect(recurrenceToCron({ kind: 'hourly', minute: 99 })).toBe('59 * * * *');
    expect(recurrenceToCron({ kind: 'daily', hour: -4, minute: 7 })).toBe('7 0 * * *');
    expect(recurrenceToCron({ kind: 'weekly', days: [9, 9], hour: 8, minute: 0 })).toBe(
      '0 8 * * 6'
    );
  });

  it('falls back to Monday when a weekly recurrence has no days selected', () => {
    expect(recurrenceToCron({ kind: 'weekly', days: [], hour: 9, minute: 0 })).toBe('0 9 * * 1');
  });

  it('passes a custom expression straight through', () => {
    expect(recurrenceToCron({ kind: 'custom', cron: '  0 9 * * MON-FRI  ' })).toBe(
      '0 9 * * MON-FRI'
    );
  });
});

describe('cron to recurrence (US-1601)', () => {
  it('reads every buildable expression back into its preset', () => {
    for (const [cron, recurrence] of BUILDABLE) {
      expect(cronToRecurrence(cron)).toEqual(recurrence);
      expect(isBuildableCron(cron)).toBe(true);
    }
  });

  it('tolerates surrounding and repeated whitespace', () => {
    expect(cronToRecurrence('  0    9  *  *  * ')).toEqual({ kind: 'daily', hour: 9, minute: 0 });
  });

  it('round-trips a buildable expression byte-for-byte', () => {
    for (const [cron] of BUILDABLE) {
      expect(recurrenceToCron(cronToRecurrence(cron))).toBe(cron);
    }
  });

  it('round-trips a preset through cron and back unchanged', () => {
    for (const [, recurrence] of BUILDABLE) {
      expect(cronToRecurrence(recurrenceToCron(recurrence))).toEqual(recurrence);
    }
  });
});

describe('unrepresentable cron stays editable (US-1601)', () => {
  it('keeps the operator text verbatim rather than rewriting it', () => {
    for (const cron of UNREPRESENTABLE) {
      const recurrence = cronToRecurrence(cron);

      expect(recurrence).toEqual({ kind: 'custom', cron });
      expect(isBuildableCron(cron)).toBe(false);
      // The fallback is what keeps the raw field editable: it re-emits the same characters.
      expect(recurrenceToCron(recurrence)).toBe(cron);
    }
  });

  it('does not round a near-miss into the closest preset', () => {
    // `*/20` is not 15 or 30 and `1-5` is not `1,2,3,4,5`; neither may be absorbed.
    expect(cronToRecurrence('*/20 * * * *').kind).toBe('custom');
    expect(cronToRecurrence('0 9 * * 1-5').kind).toBe('custom');
  });

  it('preserves an over-long expression instead of truncating it', () => {
    const overlong = `0 9 * * * ${'#'.repeat(MAX_CRON_LENGTH)}`;

    expect(cronToRecurrence(overlong)).toEqual({ kind: 'custom', cron: overlong });
  });

  it('treats an empty expression as an empty custom expression', () => {
    expect(cronToRecurrence('   ')).toEqual({ kind: 'custom', cron: '' });
    expect(isBuildableCron('')).toBe(false);
  });
});

describe('plain-language description (US-1601)', () => {
  it('describes each preset without cron syntax', () => {
    expect(describeCron('*/30 * * * *')).toBe('Every 30 minutes');
    expect(describeCron('45 * * * *')).toBe('Every hour at 45 minutes past');
    expect(describeCron('0 9 * * *')).toBe('Every day at 09:00');
    expect(describeCron('30 23 * * *')).toBe('Every day at 23:30');
    expect(describeCron('0 9 * * 1')).toBe('At 09:00 every Monday');
    expect(describeCron('15 17 * * 0,3,6')).toBe('At 17:15 every Sun, Wed and Sat');
    expect(describeCron('0 9 * * 0,1,2,3,4,5,6')).toBe('At 09:00 every day');
  });

  it('shows the raw expression when it cannot be described', () => {
    expect(describeCron('0 9 * * MON-FRI')).toBe('Custom cron expression 0 9 * * MON-FRI');
    expect(describeRecurrence({ kind: 'custom', cron: '' })).toBe('Custom cron expression');
  });

  it('renders the next occurrence in relative words', () => {
    const base = Date.parse('2026-03-01T00:00:00Z');

    expect(describeNextOccurrence(base - 1, base)).toBe('due now');
    expect(describeNextOccurrence(base + 20_000, base)).toBe('in less than a minute');
    expect(describeNextOccurrence(base + 60_000, base)).toBe('in about a minute');
    expect(describeNextOccurrence(base + 25 * 60_000, base)).toBe('in about 25 minutes');
    expect(describeNextOccurrence(base + 3_600_000, base)).toBe('in about an hour');
    expect(describeNextOccurrence(base + 5 * 3_600_000, base)).toBe('in about 5 hours');
    expect(describeNextOccurrence(base + 24 * 3_600_000, base)).toBe('in about a day');
    expect(describeNextOccurrence(base + 72 * 3_600_000, base)).toBe('in about 3 days');
  });
});

describe('time zones (US-1601)', () => {
  const at = Date.parse('2026-07-19T09:00:00Z');

  it('formats an occurrence in the schedule time zone, not the host zone', () => {
    expect(formatOccurrence(at, 'UTC')).toContain('09:00 AM');
    expect(formatOccurrence(at, 'Asia/Tokyo')).toContain('06:00 PM');
    expect(formatOccurrence(at, 'America/New_York')).toContain('05:00 AM');
  });

  it('falls back to UTC rather than throwing on an unusable zone', () => {
    expect(formatOccurrence(at, 'Mars/Olympus')).toBe(formatOccurrence(at, 'UTC'));
  });

  it('accepts real IANA zones and rejects junk and over-long input', () => {
    expect(isValidTimeZone('America/New_York')).toBe(true);
    expect(isValidTimeZone('UTC')).toBe(true);
    expect(isValidTimeZone('  Europe/London  ')).toBe(true);
    expect(isValidTimeZone('')).toBe(false);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
    expect(isValidTimeZone('A'.repeat(500))).toBe(false);
  });
});

describe('daylight saving edge cases (US-1601)', () => {
  const NY = 'America/New_York';

  it('does not lose a daily run at a wall-clock time that does not exist', () => {
    // 2026-03-08 in New York jumps 02:00 -> 03:00, so local 02:30 never happens that day.
    const [first, second] = nextScheduleRuns(
      '30 2 * * *',
      NY,
      Date.parse('2026-03-07T12:00:00Z'),
      2
    );

    // The run still fires exactly once that day, at the next real instant.
    expect(new Date(first).toISOString()).toBe('2026-03-08T07:30:00.000Z');
    expect(formatOccurrence(first, NY)).toContain('Mar 8, 2026');
    expect(formatOccurrence(first, NY)).toContain('03:30 AM');
    // The day is not skipped and the following day returns to the requested wall clock.
    expect(formatOccurrence(second, NY)).toContain('02:30 AM');
    expect(new Date(second).toISOString()).toBe('2026-03-09T06:30:00.000Z');
  });

  it('fires at both instants of a wall-clock time that happens twice', () => {
    // 2026-11-01 in New York repeats 01:00-02:00, so a 30-minute schedule sees 01:30 twice.
    const occurrences = nextScheduleRuns('*/30 * * * *', NY, Date.parse('2026-11-01T04:45:00Z'), 4);
    const labels = occurrences.map((occurrence) => formatOccurrence(occurrence, NY));

    expect(labels[1]).toContain('01:30 AM');
    expect(labels[3]).toContain('01:30 AM');
    // Same wall clock, two distinct instants an hour apart, distinguished by the offset.
    expect(occurrences[3] - occurrences[1]).toBe(3_600_000);
    expect(labels[1]).toContain('EDT');
    expect(labels[3]).toContain('EST');
    expect(new Set(occurrences).size).toBe(occurrences.length);
  });

  it('reports an unusable zone instead of silently previewing UTC times', () => {
    expect(() => nextScheduleRuns('0 9 * * *', 'Mars/Olympus', Date.now())).toThrow(
      /unknown time zone/i
    );
  });

  it('reports an unparseable expression instead of returning no occurrences', () => {
    expect(() => nextScheduleRuns('not a cron', 'UTC', Date.now())).toThrow(/Invalid schedule/);
  });

  it('previews three ascending occurrences by default', () => {
    const occurrences = nextScheduleRuns('0 9 * * *', 'UTC', Date.parse('2026-07-19T08:00:00Z'));

    expect(occurrences).toHaveLength(3);
    expect(occurrences.map((value) => new Date(value).toISOString())).toEqual([
      '2026-07-19T09:00:00.000Z',
      '2026-07-20T09:00:00.000Z',
      '2026-07-21T09:00:00.000Z'
    ]);
  });
});
