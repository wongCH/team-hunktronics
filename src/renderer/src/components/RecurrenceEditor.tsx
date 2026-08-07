import { useState } from 'react';
import clsx from 'clsx';
import type { SchedulePreview } from '@shared/types';
import {
  cronToRecurrence,
  describeCron,
  describeNextOccurrence,
  formatOccurrence,
  recurrenceToCron,
  RECURRENCE_PRESETS,
  WEEKDAY_LABELS,
  type Recurrence,
  type RecurrenceKind
} from '@shared/cronRecurrence';

/**
 * No-cron recurrence builder (US-1601).
 *
 * The scheduler still stores a cron expression, so this editor is a two-way view over one:
 * picking a preset emits cron, and an existing cron is read back into the matching preset.
 * Anything the presets cannot reproduce exactly stays in the raw text field with the
 * operator's original characters, because silently rounding a near-miss into a preset would
 * change when somebody's job fires.
 *
 * Prop-driven on purpose. Zustand serves its *initial* snapshot during server rendering, so
 * a store-connected component cannot be driven by `setState` under `renderToStaticMarkup`;
 * this mirrors the `UpdatesSettingsPanel` precedent in SettingsPage.tsx.
 */
export interface RecurrenceEditorProps {
  /** The cron expression currently held by the schedule draft. */
  cron: string;
  timeZone: string;
  onCronChange: (cron: string) => void;
  onTimeZoneChange: (timeZone: string) => void;
  /** Main-process validation + next occurrences, or null while it has not been read. */
  preview: SchedulePreview | null;
  previewError: string | null;
  /** Reference instant for the relative wording; injected so the test is not clock-bound. */
  now: number;
}

/** Fallback shapes used when the operator switches to a preset the cron does not match. */
const DEFAULTS: Record<Exclude<RecurrenceKind, 'custom'>, Recurrence> = {
  minutes: { kind: 'minutes', every: 30 },
  hourly: { kind: 'hourly', minute: 0 },
  daily: { kind: 'daily', hour: 9, minute: 0 },
  weekly: { kind: 'weekly', days: [1], hour: 9, minute: 0 }
};

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function parseTimeInput(value: string): { hour: number; minute: number } | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return { hour, minute };
}

export function RecurrenceEditor({
  cron,
  timeZone,
  onCronChange,
  onTimeZoneChange,
  preview,
  previewError,
  now
}: RecurrenceEditorProps) {
  const parsed = cronToRecurrence(cron);
  /**
   * The chosen preset is local state seeded from the expression, not derived on every
   * render: while somebody is typing in the raw field an intermediate value can become
   * representable, and re-deriving would yank the text box away mid-edit.
   */
  const [kind, setKind] = useState<RecurrenceKind>(parsed.kind);
  const recurrence: Recurrence =
    parsed.kind === kind ? parsed : kind === 'custom' ? { kind: 'custom', cron } : DEFAULTS[kind];

  const emit = (next: Recurrence) => onCronChange(recurrenceToCron(next));

  const selectKind = (next: RecurrenceKind) => {
    setKind(next);
    // Switching to custom keeps the current expression so nothing the operator typed is lost.
    if (next !== 'custom') emit(DEFAULTS[next]);
  };

  const time =
    recurrence.kind === 'daily' || recurrence.kind === 'weekly'
      ? `${pad(recurrence.hour)}:${pad(recurrence.minute)}`
      : '09:00';

  const setTime = (value: string) => {
    const parsedTime = parseTimeInput(value);
    if (!parsedTime) return;
    if (recurrence.kind === 'daily') emit({ ...recurrence, ...parsedTime });
    if (recurrence.kind === 'weekly') emit({ ...recurrence, ...parsedTime });
  };

  const toggleDay = (day: number) => {
    if (recurrence.kind !== 'weekly') return;
    const days = recurrence.days.includes(day)
      ? recurrence.days.filter((item) => item !== day)
      : [...recurrence.days, day].sort((a, b) => a - b);
    // An empty selection is meaningless, so the last remaining day cannot be cleared.
    emit({ ...recurrence, days: days.length ? days : recurrence.days });
  };

  return (
    <div className="space-y-3">
      <div>
        <label className="label" htmlFor="recurrence-kind">
          Repeats
        </label>
        <select
          id="recurrence-kind"
          className="field cursor-pointer"
          value={kind}
          onChange={(event) => selectKind(event.target.value as RecurrenceKind)}
        >
          {RECURRENCE_PRESETS.map((preset) => (
            <option key={preset.kind} value={preset.kind}>
              {preset.label}
            </option>
          ))}
        </select>
      </div>

      {recurrence.kind === 'minutes' && (
        <div>
          <label className="label" htmlFor="recurrence-interval">
            Interval
          </label>
          <select
            id="recurrence-interval"
            className="field cursor-pointer"
            value={recurrence.every}
            onChange={(event) =>
              emit({ kind: 'minutes', every: event.target.value === '15' ? 15 : 30 })
            }
          >
            <option value={15}>Every 15 minutes</option>
            <option value={30}>Every 30 minutes</option>
          </select>
        </div>
      )}

      {recurrence.kind === 'hourly' && (
        <div>
          <label className="label" htmlFor="recurrence-minute">
            Minutes past the hour
          </label>
          <input
            id="recurrence-minute"
            className="field"
            type="number"
            min={0}
            max={59}
            value={recurrence.minute}
            onChange={(event) => emit({ kind: 'hourly', minute: Number(event.target.value) || 0 })}
          />
        </div>
      )}

      {(recurrence.kind === 'daily' || recurrence.kind === 'weekly') && (
        <div>
          <label className="label" htmlFor="recurrence-time">
            Time of day
          </label>
          <input
            id="recurrence-time"
            className="field"
            type="time"
            value={time}
            onChange={(event) => setTime(event.target.value)}
          />
        </div>
      )}

      {recurrence.kind === 'weekly' && (
        <div>
          <span className="label">Days</span>
          <div className="flex flex-wrap gap-1.5">
            {WEEKDAY_LABELS.map((label, day) => (
              <button
                key={label}
                type="button"
                aria-pressed={recurrence.days.includes(day)}
                className={clsx(
                  'px-2.5 py-1 rounded-md text-xs border transition-colors',
                  recurrence.days.includes(day)
                    ? 'border-neon/40 bg-neon/15 text-neon'
                    : 'border-border text-content-muted hover:text-content'
                )}
                onClick={() => toggleDay(day)}
              >
                {label.slice(0, 3)}
              </button>
            ))}
          </div>
        </div>
      )}

      {recurrence.kind === 'custom' && (
        <div>
          <label className="label" htmlFor="recurrence-cron">
            Cron expression
          </label>
          <input
            id="recurrence-cron"
            className="field font-mono"
            value={cron}
            onChange={(event) => onCronChange(event.target.value)}
            placeholder="0 9 * * *"
          />
          <p className="text-[11px] text-content-faint mt-1">
            This expression is outside the presets, so it is kept exactly as written and is
            validated before saving.
          </p>
        </div>
      )}

      <div>
        <label className="label" htmlFor="recurrence-timezone">
          Time zone
        </label>
        <input
          id="recurrence-timezone"
          className="field"
          value={timeZone}
          onChange={(event) => onTimeZoneChange(event.target.value)}
          placeholder="UTC"
        />
      </div>

      <div className="panel bg-surface px-3 py-2.5 space-y-1">
        <p className="text-xs">{describeCron(cron)}</p>
        <p className="font-mono text-[11px] text-content-faint">{cron}</p>
        {previewError ? (
          <p role="status" className="text-[11px] text-red-300">
            {previewError}
          </p>
        ) : preview && preview.occurrences.length ? (
          <div role="status" className="text-[11px] text-content-muted space-y-0.5">
            <p>
              Next run {formatOccurrence(preview.occurrences[0], preview.timeZone)} —{' '}
              {describeNextOccurrence(preview.occurrences[0], now)}
            </p>
            {preview.occurrences.slice(1).map((occurrence) => (
              <p key={occurrence} className="text-content-faint">
                then {formatOccurrence(occurrence, preview.timeZone)}
              </p>
            ))}
          </div>
        ) : (
          <p role="status" className="text-[11px] text-content-faint">
            Upcoming runs have not been previewed yet.
          </p>
        )}
      </div>
    </div>
  );
}
