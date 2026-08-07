import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentSchedule } from '@shared/types';

vi.mock('@/lib/api', () => ({ api: {} }));

import { MissedRuns } from './SchedulePanel';

/**
 * Backlog coverage: US-1603 keeping schedules running while the app is closed.
 *
 * A schedule that stopped overnight is the failure this story exists for, so the loss has
 * to be discoverable on the row afterwards rather than announced once and forgotten. The
 * full sentence carries the coalescing rule, because a user told "17 runs were missed" who
 * then sees a single run needs to know that was the design and not a second failure.
 */
function schedule(patch: Partial<AgentSchedule> = {}): AgentSchedule {
  return {
    id: 'schedule-1',
    name: 'Heartbeat',
    agentId: 'agent-1',
    prompt: 'Sweep.',
    cron: '*/30 * * * *',
    timeZone: 'UTC',
    enabled: true,
    maxAttempts: 1,
    nextRunAt: 0,
    lastRunAt: null,
    lastRunStatus: 'idle',
    lastError: null,
    conversationId: null,
    currentRunId: null,
    createdAt: 1,
    updatedAt: 1,
    ...patch
  };
}

describe('missed run indicator (US-1603)', () => {
  it('shows nothing when no occurrence was missed', () => {
    expect(renderToStaticMarkup(<MissedRuns schedule={schedule()} />)).toBe('');
    expect(renderToStaticMarkup(<MissedRuns schedule={schedule({ missedRuns: 0 })} />)).toBe('');
  });

  it('reports the count on the row', () => {
    const html = renderToStaticMarkup(
      <MissedRuns schedule={schedule({ missedRuns: 17, missedSince: 1 })} />
    );

    expect(html).toContain('17 runs missed');
  });

  it('reads naturally for a single missed run', () => {
    expect(renderToStaticMarkup(<MissedRuns schedule={schedule({ missedRuns: 1 })} />)).toContain(
      '1 run missed'
    );
  });

  it('explains the coalescing in the full description', () => {
    const html = renderToStaticMarkup(
      <MissedRuns schedule={schedule({ missedRuns: 17, missedSince: 1 })} />
    );

    expect(html).toContain('not replayed');
  });
});
