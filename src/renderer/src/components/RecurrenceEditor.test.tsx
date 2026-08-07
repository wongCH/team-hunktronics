import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentSchedule, SchedulePreview } from '@shared/types';
import { HeartbeatDigest } from './HeartbeatDigest';
import { RecurrenceEditor } from './RecurrenceEditor';

/**
 * Backlog coverage: US-1601 recurrence builder UI and the US-1602 digest surface.
 *
 * Both components are prop-driven so they render in isolation. Zustand serves its *initial*
 * snapshot during server rendering, so a store-connected component cannot be driven by
 * `setState` under `renderToStaticMarkup`; this follows the `UpdatesSettingsPanel` precedent
 * in SettingsPage.tsx.
 */

const NOW = Date.parse('2026-07-19T08:00:00Z');

function preview(over: Partial<SchedulePreview> = {}): SchedulePreview {
  return {
    cron: '0 9 * * *',
    timeZone: 'UTC',
    description: 'Every day at 09:00',
    buildable: true,
    occurrences: [
      Date.parse('2026-07-19T09:00:00Z'),
      Date.parse('2026-07-20T09:00:00Z'),
      Date.parse('2026-07-21T09:00:00Z')
    ],
    ...over
  };
}

function editor(props: Partial<Parameters<typeof RecurrenceEditor>[0]> = {}): string {
  return renderToStaticMarkup(
    <RecurrenceEditor
      cron="0 9 * * *"
      timeZone="UTC"
      onCronChange={() => {}}
      onTimeZoneChange={() => {}}
      preview={null}
      previewError={null}
      now={NOW}
      {...props}
    />
  );
}

/** The raw cron field only exists in the custom branch, so its presence is the fallback. */
function hasRawCronField(html: string): boolean {
  return html.includes('id="recurrence-cron"');
}

function selectedOption(html: string, selectId: string): string | null {
  const select = html.slice(html.indexOf(`id="${selectId}"`));
  const match = /<option value="([^"]+)" selected=""/.exec(select);
  return match ? match[1] : null;
}

describe('recurrence builder loads an existing schedule (US-1601)', () => {
  it('opens a minutes schedule in the interval preset, not in raw cron', () => {
    const html = editor({ cron: '*/30 * * * *' });

    expect(selectedOption(html, 'recurrence-kind')).toBe('minutes');
    expect(selectedOption(html, 'recurrence-interval')).toBe('30');
    expect(hasRawCronField(html)).toBe(false);
  });

  it('opens an hourly schedule with its minutes past the hour', () => {
    const html = editor({ cron: '45 * * * *' });

    expect(selectedOption(html, 'recurrence-kind')).toBe('hourly');
    expect(html).toContain('id="recurrence-minute"');
    expect(html).toContain('value="45"');
    expect(hasRawCronField(html)).toBe(false);
  });

  it('opens a daily schedule at its configured time', () => {
    const html = editor({ cron: '30 23 * * *' });

    expect(selectedOption(html, 'recurrence-kind')).toBe('daily');
    expect(html).toContain('type="time"');
    expect(html).toContain('value="23:30"');
  });

  it('opens a weekly schedule with exactly its chosen days pressed', () => {
    const html = editor({ cron: '15 17 * * 0,3,6' });
    const pressed = [...html.matchAll(/aria-pressed="(true|false)"[^>]*>(\w{3})</g)].filter(
      ([, state]) => state === 'true'
    );

    expect(selectedOption(html, 'recurrence-kind')).toBe('weekly');
    expect(pressed.map(([, , label]) => label)).toEqual(['Sun', 'Wed', 'Sat']);
    expect(html).toContain('value="17:15"');
    expect(hasRawCronField(html)).toBe(false);
  });

  it('offers every preset by name so cron syntax is never required', () => {
    const html = editor();

    for (const label of [
      'Every 15 or 30 minutes',
      'Every hour',
      'Every day',
      'Every week',
      'Custom cron expression'
    ]) {
      expect(html).toContain(label);
    }
  });
});

describe('an unrepresentable expression stays raw and editable (US-1601)', () => {
  it('keeps a named-weekday expression exactly as written', () => {
    const html = editor({ cron: '0 9 * * MON-FRI' });

    expect(selectedOption(html, 'recurrence-kind')).toBe('custom');
    expect(hasRawCronField(html)).toBe(true);
    expect(html).toContain('value="0 9 * * MON-FRI"');
    expect(html).not.toContain('disabled');
    expect(html).toContain('kept exactly as written');
  });

  it('does not rewrite a near-miss into the closest preset', () => {
    for (const cron of ['*/20 * * * *', '0 9 * * 1-5', '0 9 1 * *', '@daily']) {
      const html = editor({ cron });

      expect(selectedOption(html, 'recurrence-kind')).toBe('custom');
      expect(html).toContain(`value="${cron}"`);
    }
  });

  it('never destroys an expression it cannot parse', () => {
    const html = editor({ cron: 'not a cron at all' });

    expect(html).toContain('value="not a cron at all"');
  });
});

describe('plain-language preview (US-1601)', () => {
  it('describes the recurrence in words alongside the expression', () => {
    expect(editor({ cron: '0 9 * * 1' })).toContain('At 09:00 every Monday');
    expect(editor({ cron: '*/15 * * * *' })).toContain('Every 15 minutes');
  });

  it('shows the next three runs in the selected time zone', () => {
    const html = editor({ cron: '0 9 * * *', timeZone: 'UTC', preview: preview() });

    expect(html).toContain('Jul 19, 2026');
    expect(html).toContain('Jul 20, 2026');
    expect(html).toContain('Jul 21, 2026');
    expect(html).toContain('09:00 AM');
    expect(html).toContain('in about an hour');
    expect(html).toContain('role="status"');
  });

  it('previews in the schedule time zone rather than the host zone', () => {
    const html = editor({
      timeZone: 'Asia/Tokyo',
      preview: preview({ timeZone: 'Asia/Tokyo' })
    });

    expect(html).toContain('06:00 PM');
    expect(html).not.toContain('09:00 AM');
  });

  it('says plainly when nothing has been previewed yet', () => {
    expect(editor()).toContain('Upcoming runs have not been previewed yet.');
  });

  it('surfaces a validation failure from the main process as inert text', () => {
    const html = editor({
      cron: 'bad',
      previewError: 'Invalid schedule: <img src=x onerror=alert(1)>'
    });

    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('escapes an expression that tries to inject markup', () => {
    const html = editor({ cron: '<script>alert(1)</script>' });

    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });
});

describe('heartbeat digest surface (US-1602)', () => {
  function schedule(over: Partial<AgentSchedule> = {}): AgentSchedule {
    return {
      id: 'schedule-1',
      name: 'Team heartbeat',
      target: 'team',
      agentId: 'root',
      prompt: '',
      cron: '*/30 * * * *',
      timeZone: 'UTC',
      toolMode: 'read-only',
      enabled: true,
      maxAttempts: 1,
      nextRunAt: NOW,
      lastRunAt: null,
      lastRunStatus: 'idle',
      lastError: null,
      conversationId: null,
      currentRunId: null,
      createdAt: 1,
      updatedAt: 1,
      ...over
    };
  }

  it('shows the last sweep, its fingerprint and its digest', () => {
    const html = renderToStaticMarkup(
      <HeartbeatDigest
        schedule={schedule({
          lastSweepAt: NOW,
          lastDigestFingerprint: 'a1b2c3d4',
          lastDigestSummary: 'Team heartbeat digest a1b2c3d4\nNeeds attention: 2.'
        })}
      />
    );

    expect(html).toContain('#a1b2c3d4');
    expect(html).toContain('Needs attention: 2.');
    expect(html).toContain('Swept');
  });

  it('says the digest grants no permission', () => {
    const html = renderToStaticMarkup(
      <HeartbeatDigest schedule={schedule({ lastDigestSummary: 'FAILED (1):' })} />
    );

    expect(html).toMatch(/grants no permission/i);
    expect(html).toMatch(/Reported by agents and tools/i);
  });

  it('renders agent-authored digest text as escaped text, never as markup', () => {
    const hostile =
      'FAILED (1):\n- Lead: Task "<img src=x onerror=alert(1)>" failed: <script>alert(2)</script>';
    const html = renderToStaticMarkup(
      <HeartbeatDigest schedule={schedule({ lastDigestSummary: hostile })} />
    );

    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('&lt;script&gt;alert(2)&lt;/script&gt;');
  });

  it('stays out of the way for an ordinary single-agent schedule', () => {
    const html = renderToStaticMarkup(
      <HeartbeatDigest schedule={schedule({ target: 'agent', lastDigestSummary: 'leak' })} />
    );

    expect(html).toBe('');
  });

  it('is not swept yet before the first run', () => {
    expect(renderToStaticMarkup(<HeartbeatDigest schedule={schedule()} />)).toContain(
      'Not swept yet'
    );
  });
});

describe('no untrusted text reaches the DOM as markup (US-1602)', () => {
  it('never uses dangerouslySetInnerHTML in the schedules surface', () => {
    const files = ['RecurrenceEditor.tsx', 'HeartbeatDigest.tsx', 'SchedulePanel.tsx'];

    for (const file of files) {
      // Matches real usage only, so a comment explaining the rule is not a violation of it.
      expect(readFileSync(join(__dirname, file), 'utf8')).not.toMatch(
        /dangerouslySetInnerHTML\s*[=:]/
      );
    }
  });
});
