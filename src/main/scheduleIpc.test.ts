import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentConfig, AgentSchedule, SchedulePreview } from '@shared/types';
import type { Store } from './store';
import type { ScheduleService } from './scheduleService';

/**
 * Backlog coverage: US-1601 (recurrence + validated custom cron) and US-1602 (team target).
 *
 * The renderer is not a trust boundary, so every bound the schedule form appears to enforce
 * has to be re-enforced here. These tests drive the registered handlers directly with an
 * in-memory Store double, exactly like ipc.test.ts does for the other channels.
 */
const { handlers } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>()
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...a: unknown[]) => unknown) => handlers.set(channel, fn)
  },
  shell: { openExternal: vi.fn() },
  dialog: { showOpenDialog: vi.fn() },
  BrowserWindow: class {}
}));
vi.mock('./providers', () => ({ getProvider: vi.fn() }));
vi.mock('./github/deviceFlow', () => ({ startDeviceFlow: vi.fn() }));

import { registerScheduleIpc } from './ipc';
import { MAX_CRON_LENGTH } from '@shared/cronRecurrence';
import { MAX_DIGEST_CHARS } from './teamHeartbeat';
import { IPC } from '@shared/ipc';

function orchestrator(): AgentConfig {
  return {
    id: 'root',
    name: 'Jennifer',
    title: 'Chief of Staff',
    role: 'orchestrator',
    reportsTo: null,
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

class FakeStore {
  saved: AgentSchedule[] = [];
  agents: AgentConfig[] = [orchestrator(), { ...orchestrator(), id: 'lead', role: 'team-lead' }];
  async listSchedules() {
    return this.saved;
  }
  async saveSchedule(schedule: AgentSchedule) {
    this.saved = [schedule, ...this.saved.filter((item) => item.id !== schedule.id)];
    return this.saved;
  }
  async deleteSchedule(id: string) {
    this.saved = this.saved.filter((item) => item.id !== id);
    return this.saved;
  }
  async listAgents() {
    return this.agents;
  }
}

let store: FakeStore;

const invoke = async (channel: string, ...args: unknown[]): Promise<unknown> =>
  handlers.get(channel)!(null, ...args);

/** A payload that passes validation, so each test can vary exactly one field. */
function payload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'schedule-1',
    name: 'Daily research',
    agentId: 'lead',
    prompt: 'Research one topic.',
    cron: '0 9 * * *',
    timeZone: 'UTC',
    ...over
  };
}

beforeEach(() => {
  handlers.clear();
  store = new FakeStore();
  registerScheduleIpc(
    store as unknown as Store,
    {
      runNow: vi.fn(async () => null)
    } as unknown as ScheduleService
  );
});

describe('schedules:save validation (US-1601)', () => {
  it('rejects a payload that is not an object', async () => {
    await expect(invoke(IPC.schedulesSave, 'nope')).rejects.toThrow(/Invalid schedule payload/);
    await expect(invoke(IPC.schedulesSave, null)).rejects.toThrow(/Invalid schedule payload/);
  });

  it('bounds the name and the agent id', async () => {
    await expect(invoke(IPC.schedulesSave, payload({ name: '   ' }))).rejects.toThrow(
      /schedule name/
    );
    await expect(invoke(IPC.schedulesSave, payload({ name: 'n'.repeat(241) }))).rejects.toThrow(
      /schedule name/
    );
    await expect(invoke(IPC.schedulesSave, payload({ agentId: '' }))).rejects.toThrow(
      /scheduled agent/
    );
    await expect(invoke(IPC.schedulesSave, payload({ agentId: 'a'.repeat(201) }))).rejects.toThrow(
      /scheduled agent/
    );
  });

  it('bounds the prompt', async () => {
    await expect(invoke(IPC.schedulesSave, payload({ prompt: '' }))).rejects.toThrow(/prompt/);
    await expect(
      invoke(IPC.schedulesSave, payload({ prompt: 'x'.repeat(100_001) }))
    ).rejects.toThrow(/prompt/);
  });

  it('bounds the cron expression', async () => {
    await expect(invoke(IPC.schedulesSave, payload({ cron: '  ' }))).rejects.toThrow(
      /cron expression is required/
    );
    await expect(
      invoke(IPC.schedulesSave, payload({ cron: '*'.repeat(MAX_CRON_LENGTH + 1) }))
    ).rejects.toThrow(/cron expression is required/);
  });

  it('rejects a custom expression that does not parse instead of storing it', async () => {
    // AC: "A custom cron expression remains available and is validated before save".
    await expect(invoke(IPC.schedulesSave, payload({ cron: 'every tuesday' }))).rejects.toThrow(
      /Invalid schedule/
    );
    await expect(invoke(IPC.schedulesSave, payload({ cron: '99 9 * * *' }))).rejects.toThrow(
      /Invalid schedule/
    );
    expect(store.saved).toEqual([]);
  });

  it('accepts a custom expression the builder cannot represent', async () => {
    // AC: "Existing cron-based schedules keep working unchanged".
    await invoke(IPC.schedulesSave, payload({ cron: '0 9 * * MON-FRI' }));

    expect(store.saved[0].cron).toBe('0 9 * * MON-FRI');
    expect(store.saved[0].nextRunAt).toBeGreaterThan(Date.now());
  });

  it('rejects an unknown time zone rather than silently using UTC', async () => {
    await expect(invoke(IPC.schedulesSave, payload({ timeZone: 'Mars/Olympus' }))).rejects.toThrow(
      /Unknown time zone/
    );
    await expect(invoke(IPC.schedulesSave, payload({ timeZone: 'A'.repeat(300) }))).rejects.toThrow(
      /Unknown time zone/
    );
  });

  it('clamps the attempt budget and normalises optional fields', async () => {
    await invoke(
      IPC.schedulesSave,
      payload({ maxAttempts: 99, currentAttempt: -5, lastError: 'e'.repeat(20_000) })
    );

    expect(store.saved[0].maxAttempts).toBe(3);
    expect(store.saved[0].currentAttempt).toBe(0);
    expect(store.saved[0].lastError).toHaveLength(10_000);
  });

  it('truncates a renderer-supplied digest so it cannot bloat the store', async () => {
    await invoke(
      IPC.schedulesSave,
      payload({
        target: 'team',
        agentId: 'root',
        prompt: '',
        lastDigestFingerprint: 'f'.repeat(500),
        lastDigestSummary: 's'.repeat(MAX_DIGEST_CHARS * 2)
      })
    );

    expect(store.saved[0].lastDigestFingerprint).toHaveLength(64);
    expect(store.saved[0].lastDigestSummary).toHaveLength(MAX_DIGEST_CHARS);
  });
});

describe('schedules:save team target validation (US-1602)', () => {
  it('does not require a prompt because the sweep digest supplies it', async () => {
    await invoke(IPC.schedulesSave, payload({ target: 'team', agentId: 'root', prompt: '' }));

    expect(store.saved[0].target).toBe('team');
    expect(store.saved[0].prompt).toBe('');
  });

  it('forces a team heartbeat to read-only tools', async () => {
    await invoke(
      IPC.schedulesSave,
      payload({ target: 'team', agentId: 'root', prompt: '', toolMode: undefined })
    );

    expect(store.saved[0].toolMode).toBe('read-only');
  });

  it('refuses a team heartbeat owned by anyone but the active orchestrator', async () => {
    await expect(
      invoke(IPC.schedulesSave, payload({ target: 'team', agentId: 'lead', prompt: '' }))
    ).rejects.toThrow(/owned by the active orchestrator/);
    expect(store.saved).toEqual([]);
  });

  it('refuses a team heartbeat when no active orchestrator exists', async () => {
    store.agents = store.agents.map((agent) =>
      agent.role === 'orchestrator' ? { ...agent, archived: true } : agent
    );

    await expect(
      invoke(IPC.schedulesSave, payload({ target: 'team', agentId: 'root', prompt: '' }))
    ).rejects.toThrow(/needs an active orchestrator/);
  });

  it('treats an unknown target as a single-agent schedule', async () => {
    await invoke(IPC.schedulesSave, payload({ target: 'everything' }));

    expect(store.saved[0].target).toBe('agent');
  });
});

describe('schedules:preview validation (US-1601)', () => {
  it('rejects a payload that is not an object', async () => {
    await expect(invoke(IPC.schedulesPreview, 42)).rejects.toThrow(
      /Invalid schedule preview payload/
    );
  });

  it('bounds the cron expression and the time zone', async () => {
    await expect(invoke(IPC.schedulesPreview, { cron: '', timeZone: 'UTC' })).rejects.toThrow(
      /cron expression is required/
    );
    await expect(
      invoke(IPC.schedulesPreview, { cron: '*'.repeat(MAX_CRON_LENGTH + 1), timeZone: 'UTC' })
    ).rejects.toThrow(/cron expression is required/);
    await expect(
      invoke(IPC.schedulesPreview, { cron: '0 9 * * *', timeZone: 'Mars/Olympus' })
    ).rejects.toThrow(/Unknown time zone/);
  });

  it('reports an unparseable expression instead of previewing nothing', async () => {
    await expect(
      invoke(IPC.schedulesPreview, { cron: 'not a cron', timeZone: 'UTC' })
    ).rejects.toThrow(/Invalid schedule/);
  });

  it('previews three occurrences in the requested zone with a plain-language description', async () => {
    const preview = (await invoke(IPC.schedulesPreview, {
      cron: ' 0 9 * * 1 ',
      timeZone: ' America/New_York '
    })) as SchedulePreview;

    expect(preview.cron).toBe('0 9 * * 1');
    expect(preview.timeZone).toBe('America/New_York');
    expect(preview.description).toBe('At 09:00 every Monday');
    expect(preview.buildable).toBe(true);
    expect(preview.occurrences).toHaveLength(3);
    expect(preview.occurrences[0]).toBeLessThan(preview.occurrences[1]);
  });

  it('marks an expression the builder cannot represent as not buildable', async () => {
    const preview = (await invoke(IPC.schedulesPreview, {
      cron: '0 9 * * MON-FRI',
      timeZone: 'UTC'
    })) as SchedulePreview;

    expect(preview.buildable).toBe(false);
    expect(preview.description).toContain('0 9 * * MON-FRI');
    expect(preview.occurrences).toHaveLength(3);
  });
});
