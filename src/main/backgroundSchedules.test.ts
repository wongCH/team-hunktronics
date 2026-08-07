import { describe, expect, it, vi } from 'vitest';
import type { AgentConfig, AgentSchedule, Conversation, RunView } from '@shared/types';
import {
  backgroundTooltip,
  describeBackground,
  describeMissedRuns,
  quitOnLastWindowClosed
} from '@shared/background';
import { BackgroundMode } from './backgroundSchedules';
import {
  MAX_MISSED_SCAN,
  ScheduleService,
  missedOccurrences,
  nextScheduleRun
} from './scheduleService';

/**
 * Backlog coverage: US-1603 keeping schedules running while the app is closed.
 *
 * Two things here are load-bearing and neither is obvious. A night of missed occurrences
 * must produce ONE catch-up run, not a replay of the backlog — a thirty-minute heartbeat
 * fired sixteen times at breakfast is a burst of duplicate agent work, not a recovery. And
 * background execution must be an explicit consent that is always visible while it is on,
 * because it is the mode in which an agent spends tokens and touches tools with nobody
 * watching.
 */

function schedule(patch: Partial<AgentSchedule> = {}): AgentSchedule {
  return {
    id: 'schedule-1',
    name: 'Half-hourly heartbeat',
    agentId: 'agent-1',
    prompt: 'Sweep the team.',
    cron: '*/30 * * * *',
    timeZone: 'UTC',
    enabled: true,
    maxAttempts: 1,
    nextRunAt: Date.parse('2026-08-06T22:00:00Z'),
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

function agent(): AgentConfig {
  return {
    id: 'agent-1',
    name: 'Agent',
    title: 'Specialist',
    role: 'specialist',
    reportsTo: 'root',
    connectionId: 'connection-1',
    model: 'model-1',
    soul: '',
    tools: [],
    skills: [],
    autonomy: 'draft',
    delegatesTo: [],
    createdAt: 1,
    updatedAt: 1
  };
}

// ---------------------------------------------------------------------------
// Counting what was missed
// ---------------------------------------------------------------------------

describe('missed occurrences (US-1603)', () => {
  const overnight = Date.parse('2026-08-07T06:00:00Z');

  it('counts every occurrence that fell due while the app was closed', () => {
    // 22:00 to 06:00 at half-hourly, inclusive of the first: 17 occurrences.
    const missed = missedOccurrences(schedule(), overnight);

    expect(missed.count).toBe(17);
    expect(missed.since).toBe(Date.parse('2026-08-06T22:00:00Z'));
    expect(missed.capped).toBe(false);
  });

  it('reports nothing missed when the next run is still in the future', () => {
    expect(missedOccurrences(schedule(), Date.parse('2026-08-06T21:00:00Z'))).toEqual({
      count: 0,
      since: null,
      capped: false
    });
  });

  it('counts an occurrence that is due at this very moment', () => {
    expect(missedOccurrences(schedule(), Date.parse('2026-08-06T22:00:00Z')).count).toBe(1);
  });

  it('saturates rather than walking a month of a one-minute schedule', () => {
    const missed = missedOccurrences(
      schedule({ cron: '* * * * *', nextRunAt: Date.parse('2026-07-01T00:00:00Z') }),
      Date.parse('2026-08-01T00:00:00Z')
    );

    expect(missed.count).toBe(MAX_MISSED_SCAN);
    expect(missed.capped).toBe(true);
  });

  it('honours a lower cap without walking past it', () => {
    expect(missedOccurrences(schedule(), overnight, 5)).toEqual({
      count: 5,
      since: Date.parse('2026-08-06T22:00:00Z'),
      capped: true
    });
  });

  it('reports one late occurrence rather than throwing on an unparseable cron', () => {
    const missed = missedOccurrences(schedule({ cron: 'not a cron' }), overnight);

    expect(missed.count).toBe(1);
    expect(missed.since).toBe(Date.parse('2026-08-06T22:00:00Z'));
  });

  it('treats a schedule that has never been scheduled as having missed nothing', () => {
    expect(missedOccurrences(schedule({ nextRunAt: 0 }), overnight).count).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Reconciliation at launch
// ---------------------------------------------------------------------------

describe('launch reconciliation (US-1603)', () => {
  const overnight = Date.parse('2026-08-07T06:00:00Z');

  function service(schedules: AgentSchedule[], saved: AgentSchedule[]) {
    return new ScheduleService({
      listSchedules: async () => schedules,
      saveSchedule: async (value) => {
        saved.push(value);
        const index = schedules.findIndex((item) => item.id === value.id);
        if (index >= 0) schedules[index] = value;
      },
      getAgent: async () => agent(),
      getConversation: async () => undefined,
      saveConversation: async () => undefined,
      startRun: async (): Promise<RunView> => {
        throw new Error('not used');
      },
      now: () => overnight
    });
  }

  it('records what was missed without replaying it', async () => {
    const saved: AgentSchedule[] = [];
    const reconciled = await service([schedule()], saved).reconcile();

    expect(reconciled).toHaveLength(1);
    expect(reconciled[0].missedRuns).toBe(17);
    expect(reconciled[0].missedSince).toBe(Date.parse('2026-08-06T22:00:00Z'));
    expect(reconciled[0].reconciledAt).toBe(overnight);
    // The schedule is left overdue on purpose: the ordinary tick is what fires the single
    // catch-up run, and it advances `nextRunAt` past now.
    expect(reconciled[0].nextRunAt).toBe(Date.parse('2026-08-06T22:00:00Z'));
    expect(saved).toHaveLength(1);
  });

  it('leaves a paused schedule alone', async () => {
    const saved: AgentSchedule[] = [];

    expect(await service([schedule({ enabled: false })], saved).reconcile()).toEqual([]);
    expect(saved).toEqual([]);
  });

  it('does not rewrite a schedule that missed nothing', async () => {
    const saved: AgentSchedule[] = [];
    const upcoming = schedule({ nextRunAt: Date.parse('2026-08-07T12:00:00Z') });

    expect(await service([upcoming], saved).reconcile()).toEqual([]);
    expect(saved).toEqual([]);
  });

  it('clears a stale count from a previous launch', async () => {
    const saved: AgentSchedule[] = [];
    const stale = schedule({
      nextRunAt: Date.parse('2026-08-07T12:00:00Z'),
      missedRuns: 9,
      missedSince: 1
    });

    const reconciled = await service([stale], saved).reconcile();

    expect(reconciled[0].missedRuns).toBe(0);
    expect(reconciled[0].missedSince).toBeNull();
  });

  it('reconciles the other schedules when one cannot be saved', async () => {
    const schedules = [schedule(), schedule({ id: 'schedule-2' })];
    const instance = new ScheduleService({
      listSchedules: async () => schedules,
      saveSchedule: async (value) => {
        if (value.id === 'schedule-1') throw new Error('disk full');
      },
      getAgent: async () => agent(),
      getConversation: async () => undefined,
      saveConversation: async () => undefined,
      startRun: async (): Promise<RunView> => {
        throw new Error('not used');
      },
      now: () => overnight
    });

    const reconciled = await instance.reconcile();

    expect(reconciled.map((item) => item.id)).toEqual(['schedule-2']);
  });

  it('never throws on the startup path when schedules cannot be read', async () => {
    const instance = new ScheduleService({
      listSchedules: async () => {
        throw new Error('schedules.json is unreadable');
      },
      saveSchedule: async () => undefined,
      getAgent: async () => agent(),
      getConversation: async () => undefined,
      saveConversation: async () => undefined,
      startRun: async (): Promise<RunView> => {
        throw new Error('not used');
      },
      now: () => overnight
    });

    await expect(instance.reconcile()).resolves.toEqual([]);
  });

  it('coalesces the whole backlog into one run that skips past every missed slot', async () => {
    // The behaviour the count is describing: one execution, and the next occurrence is the
    // first one AFTER the catch-up, not the second one that was missed.
    const saved: AgentSchedule[] = [];
    let stored = schedule();
    let conversation: Conversation | undefined;
    const startRun = vi.fn(async (): Promise<RunView> => ({
      id: 'run-1',
      streamId: 'stream-1',
      idempotencyKey: 'key',
      conversationId: 'conversation-1',
      agentId: 'agent-1',
      connectionId: 'connection-1',
      model: 'model-1',
      status: 'running',
      error: null,
      createdAt: overnight,
      updatedAt: overnight
    }));
    const instance = new ScheduleService({
      listSchedules: async () => [stored],
      saveSchedule: async (value) => {
        stored = value;
        saved.push(value);
      },
      getAgent: async () => agent(),
      getConversation: async () => conversation,
      saveConversation: async (value) => {
        conversation = value as Conversation;
      },
      startRun,
      createId: () => 'conversation-1',
      now: () => overnight
    });

    await instance.reconcile();
    await instance.tick(overnight);

    expect(startRun).toHaveBeenCalledTimes(1);
    expect(stored.nextRunAt).toBe(nextScheduleRun('*/30 * * * *', 'UTC', overnight));
    expect(stored.nextRunAt).toBeGreaterThan(overnight);
    // The record of the loss survives the catch-up, so it is still discoverable afterwards.
    expect(stored.missedRuns).toBe(17);
  });
});

// ---------------------------------------------------------------------------
// Background execution
// ---------------------------------------------------------------------------

describe('background execution (US-1603)', () => {
  function host() {
    const calls: Array<{ visible: boolean; tooltip: string }> = [];
    return {
      calls,
      setTray: (visible: boolean, tooltip: string) => calls.push({ visible, tooltip })
    };
  }

  it('is off until it is explicitly turned on', () => {
    const tray = host();
    const mode = new BackgroundMode(tray);

    expect(mode.enabled).toBe(false);
    expect(tray.calls).toEqual([]);
  });

  it('refuses anything but an explicit true, so a corrupt setting cannot arm it', () => {
    const mode = new BackgroundMode(host());

    mode.apply('true');
    mode.apply(1);

    expect(mode.enabled).toBe(false);
  });

  it('shows the tray once and does not create a second one', () => {
    const tray = host();
    const mode = new BackgroundMode(tray);

    expect(mode.apply(true, 'running')).toBe(true);
    expect(mode.apply(true, 'running')).toBe(false);

    expect(tray.calls).toEqual([{ visible: true, tooltip: 'running' }]);
  });

  it('removes the tray when the mode is turned off', () => {
    const tray = host();
    const mode = new BackgroundMode(tray);

    mode.apply(true, 'running');
    mode.apply(false);

    expect(mode.enabled).toBe(false);
    expect(tray.calls[1].visible).toBe(false);
  });

  it('never shows a tray for a mode that is off', () => {
    const tray = host();
    const mode = new BackgroundMode(tray);

    mode.refresh('running');

    expect(tray.calls).toEqual([]);
  });

  it('holds the app open on every platform only while the mode is on', () => {
    const mode = new BackgroundMode(host());

    // Off: unchanged from the behaviour the app already had.
    expect(mode.quitOnLastWindowClosed('win32')).toBe(true);
    expect(mode.quitOnLastWindowClosed('linux')).toBe(true);
    expect(mode.quitOnLastWindowClosed('darwin')).toBe(false);

    mode.apply(true);

    expect(mode.quitOnLastWindowClosed('win32')).toBe(false);
    expect(mode.quitOnLastWindowClosed('linux')).toBe(false);
    expect(mode.quitOnLastWindowClosed('darwin')).toBe(false);
  });

  it('quits on the last window when the mode is off, whatever the platform reports', () => {
    expect(quitOnLastWindowClosed({ enabled: false, platform: 'freebsd' })).toBe(true);
    expect(quitOnLastWindowClosed({ enabled: true, platform: 'freebsd' })).toBe(false);
  });
});

describe('background wording (US-1603)', () => {
  it('says how many schedules a tray item is actually holding open', () => {
    expect(backgroundTooltip([schedule()])).toContain('1 schedule');
    expect(backgroundTooltip([schedule(), schedule({ id: 'b' })])).toContain('2 schedules');
    expect(backgroundTooltip([schedule({ enabled: false })])).toContain('no schedule is on');
    expect(backgroundTooltip([])).toContain('no schedule is on');
  });

  it('states the consequence of leaving background execution off', () => {
    const off = describeBackground({ enabled: false, schedules: [schedule()] });

    expect(off).toContain('quits the app');
    expect(off).toContain('not replayed');
  });

  it('states that a tray item is the way back and the way out when it is on', () => {
    const on = describeBackground({ enabled: true, schedules: [schedule()] });

    expect(on).toContain('keeps running');
    expect(on).toContain('tray item');
  });

  it('does not claim anything is running when no schedule is on', () => {
    expect(
      describeBackground({ enabled: true, schedules: [schedule({ enabled: false })] })
    ).toContain('nothing is being run');
  });

  it('says nothing at all when no run was missed', () => {
    expect(describeMissedRuns({ missedRuns: 0, missedSince: null }, String)).toBeNull();
    expect(describeMissedRuns({}, String)).toBeNull();
  });

  it('pairs the missed count with the fact that it was coalesced', () => {
    const summary = describeMissedRuns({ missedRuns: 17, missedSince: 1 }, () => 'last night');

    expect(summary).toContain('17 runs were missed');
    expect(summary).toContain('single run');
    expect(summary).toContain('last night');
  });

  it('reads naturally for exactly one missed run', () => {
    expect(describeMissedRuns({ missedRuns: 1, missedSince: null }, String)).toContain(
      '1 run was missed'
    );
  });
});
