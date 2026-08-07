/**
 * Plain-language recurrence builder for schedules (US-1601).
 *
 * The scheduler itself still consumes a cron expression, so this module is only a
 * translation layer in both directions:
 *
 *   recurrence -> cron   so an operator never has to type `*&#47;30 * * * *`
 *   cron -> recurrence   so an existing schedule re-opens in the builder it came from
 *
 * The reverse direction is deliberately conservative. Anything the builder cannot
 * represent EXACTLY — named or ranged weekdays, `7` for Sunday, day-of-month, month
 * fields, seconds, step values other than 15 and 30 — falls back to `custom`, which
 * keeps the operator's original text verbatim. A near-miss is never rounded into a
 * preset, because that would silently change when somebody's job fires.
 *
 * Pure and dependency-free so the renderer, the main process, and the tests all share
 * one implementation. Computing actual occurrence timestamps needs cron-parser and
 * therefore stays in the main process (see `nextScheduleRuns`).
 */

/** The recurrence shapes the builder can express without cron syntax. */
export type Recurrence =
  | { kind: 'minutes'; every: 15 | 30 }
  | { kind: 'hourly'; minute: number }
  | { kind: 'daily'; hour: number; minute: number }
  | { kind: 'weekly'; days: number[]; hour: number; minute: number }
  | { kind: 'custom'; cron: string };

export type RecurrenceKind = Recurrence['kind'];

/** Longest cron text accepted anywhere; mirrors the main-process schedule validator. */
export const MAX_CRON_LENGTH = 200;
/** Longest IANA time zone name accepted; the longest real one is well under this. */
export const MAX_TIME_ZONE_LENGTH = 100;
/** How many upcoming occurrences the save-time preview shows. */
export const SCHEDULE_PREVIEW_COUNT = 3;

/** Cron day-of-week numbering: 0 is Sunday. */
export const WEEKDAY_LABELS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday'
] as const;

const SHORT_WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

/** The presets offered in the picker, in display order. */
export const RECURRENCE_PRESETS: ReadonlyArray<{ kind: RecurrenceKind; label: string }> = [
  { kind: 'minutes', label: 'Every 15 or 30 minutes' },
  { kind: 'hourly', label: 'Every hour' },
  { kind: 'daily', label: 'Every day' },
  { kind: 'weekly', label: 'Every week' },
  { kind: 'custom', label: 'Custom cron expression' }
];

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(numeric)));
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** Normalizes weekday input: unique, in range, ascending. Empty input means every day. */
function normalizeDays(days: readonly number[]): number[] {
  const unique = [...new Set(days.map((day) => clampInt(day, 0, 6, 0)))].sort((a, b) => a - b);
  return unique.length ? unique : [1];
}

/** Collapses a recurrence into the cron expression the existing scheduler consumes. */
export function recurrenceToCron(recurrence: Recurrence): string {
  switch (recurrence.kind) {
    case 'minutes':
      return `*/${recurrence.every === 15 ? 15 : 30} * * * *`;
    case 'hourly':
      return `${clampInt(recurrence.minute, 0, 59, 0)} * * * *`;
    case 'daily':
      return `${clampInt(recurrence.minute, 0, 59, 0)} ${clampInt(recurrence.hour, 0, 23, 9)} * * *`;
    case 'weekly':
      return `${clampInt(recurrence.minute, 0, 59, 0)} ${clampInt(recurrence.hour, 0, 23, 9)} * * ${normalizeDays(
        recurrence.days
      ).join(',')}`;
    case 'custom':
    default:
      return recurrence.cron.trim();
  }
}

const INTEGER_FIELD = /^\d{1,2}$/;

function parseField(field: string, min: number, max: number): number | null {
  if (!INTEGER_FIELD.test(field)) return null;
  const value = Number(field);
  return value >= min && value <= max ? value : null;
}

/**
 * Reads a cron expression back into a builder recurrence.
 *
 * Returns `{ kind: 'custom', cron }` whenever the expression is anything the builder
 * cannot reproduce byte-for-byte, so `recurrenceToCron(cronToRecurrence(x)) === x.trim()`
 * holds for every input. That is the property that makes the round trip non-destructive.
 */
export function cronToRecurrence(cron: string): Recurrence {
  const raw = (cron ?? '').trim();
  const custom: Recurrence = { kind: 'custom', cron: raw };
  if (!raw || raw.length > MAX_CRON_LENGTH) return custom;

  const fields = raw.split(/\s+/);
  // Six fields means a seconds column, which the builder does not offer.
  if (fields.length !== 5) return custom;
  const [minuteField, hourField, dayOfMonth, month, dayOfWeek] = fields;
  if (dayOfMonth !== '*' || month !== '*') return custom;

  if (hourField === '*' && dayOfWeek === '*') {
    const step = minuteField.match(/^\*\/(\d{1,2})$/);
    if (step) {
      const every = Number(step[1]);
      return every === 15 || every === 30 ? { kind: 'minutes', every } : custom;
    }
    const minute = parseField(minuteField, 0, 59);
    return minute === null ? custom : { kind: 'hourly', minute };
  }

  const minute = parseField(minuteField, 0, 59);
  const hour = parseField(hourField, 0, 23);
  if (minute === null || hour === null) return custom;

  if (dayOfWeek === '*') return { kind: 'daily', hour, minute };

  // Only a plain ascending list of 0-6 is representable. `7`, `SUN`, `1-5` and `*/2`
  // all stay raw so the builder never rewrites the operator's meaning.
  const parts = dayOfWeek.split(',');
  const days: number[] = [];
  for (const part of parts) {
    const day = parseField(part, 0, 6);
    if (day === null || days.includes(day)) return custom;
    days.push(day);
  }
  if (!days.length) return custom;
  if (days.some((day, index) => index > 0 && day <= days[index - 1])) return custom;
  return { kind: 'weekly', days, hour, minute };
}

/** True when the builder can round-trip this expression without changing it. */
export function isBuildableCron(cron: string): boolean {
  return cronToRecurrence(cron).kind !== 'custom';
}

function formatTimeOfDay(hour: number, minute: number): string {
  return `${pad(clampInt(hour, 0, 23, 0))}:${pad(clampInt(minute, 0, 59, 0))}`;
}

function listWeekdays(days: readonly number[]): string {
  const normalized = normalizeDays(days);
  if (normalized.length === 7) return 'every day';
  const labels = normalized.map((day) => SHORT_WEEKDAY_LABELS[day]);
  if (labels.length === 1) return `every ${WEEKDAY_LABELS[normalized[0]]}`;
  return `every ${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
}

/** One sentence an operator can check against what they meant to build. */
export function describeRecurrence(recurrence: Recurrence): string {
  switch (recurrence.kind) {
    case 'minutes':
      return `Every ${recurrence.every === 15 ? 15 : 30} minutes`;
    case 'hourly':
      return `Every hour at ${pad(clampInt(recurrence.minute, 0, 59, 0))} minutes past`;
    case 'daily':
      return `Every day at ${formatTimeOfDay(recurrence.hour, recurrence.minute)}`;
    case 'weekly':
      return `At ${formatTimeOfDay(recurrence.hour, recurrence.minute)} ${listWeekdays(recurrence.days)}`;
    case 'custom':
    default:
      return recurrence.cron.trim()
        ? `Custom cron expression ${recurrence.cron.trim()}`
        : 'Custom cron expression';
  }
}

/** Describes the cron expression itself, falling back to the raw text when custom. */
export function describeCron(cron: string): string {
  return describeRecurrence(cronToRecurrence(cron));
}

/**
 * Renders one occurrence in the schedule's own time zone.
 *
 * The locale is pinned by default so the preview and its tests agree; the time zone is
 * the operator's choice and is what actually matters for confirming a daylight-saving
 * shift. An unusable time zone falls back to UTC rather than throwing into the UI.
 */
export function formatOccurrence(at: number, timeZone: string, locale = 'en-US'): string {
  const options: Intl.DateTimeFormatOptions = {
    weekday: 'short',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short'
  };
  try {
    return new Intl.DateTimeFormat(locale, { ...options, timeZone }).format(new Date(at));
  } catch {
    return new Intl.DateTimeFormat(locale, { ...options, timeZone: 'UTC' }).format(new Date(at));
  }
}

/** Relative wording for the very next occurrence, e.g. "in about 25 minutes". */
export function describeNextOccurrence(at: number, from: number): string {
  const deltaMs = at - from;
  if (deltaMs <= 0) return 'due now';
  const minutes = Math.round(deltaMs / 60_000);
  if (minutes < 1) return 'in less than a minute';
  if (minutes === 1) return 'in about a minute';
  if (minutes < 60) return `in about ${minutes} minutes`;
  const hours = Math.round(minutes / 60);
  if (hours === 1) return 'in about an hour';
  if (hours < 24) return `in about ${hours} hours`;
  const days = Math.round(hours / 24);
  return days === 1 ? 'in about a day' : `in about ${days} days`;
}

/** True when the string is an IANA zone this runtime can actually format with. */
export function isValidTimeZone(timeZone: string): boolean {
  const value = (timeZone ?? '').trim();
  if (!value || value.length > MAX_TIME_ZONE_LENGTH) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format(0);
    return true;
  } catch {
    return false;
  }
}
