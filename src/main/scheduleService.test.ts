import { describe, expect, it, vi } from 'vitest';
import type { AgentConfig, AgentSchedule, Conversation, RunEvent, RunView } from '@shared/types';
import { nextScheduleRun, ScheduleService } from './scheduleService';
import { heartbeatPrompt, type HeartbeatDigest } from './teamHeartbeat';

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

function schedule(nextRunAt: number): AgentSchedule {
  return {
    id: 'schedule-1',
    name: 'Daily research',
    agentId: 'agent-1',
    prompt: 'Research one topic.',
    cron: '0 9 * * *',
    timeZone: 'UTC',
    toolMode: 'read-only',
    enabled: true,
    maxAttempts: 1,
    nextRunAt,
    lastRunAt: null,
    lastRunStatus: 'idle',
    lastError: null,
    conversationId: null,
    currentRunId: null,
    createdAt: 1,
    updatedAt: 1
  };
}

describe('ScheduleService', () => {
  it('calculates the next occurrence in the configured timezone', () => {
    const next = nextScheduleRun('0 9 * * *', 'UTC', Date.parse('2026-07-19T08:00:00Z'));
    expect(new Date(next).toISOString()).toBe('2026-07-19T09:00:00.000Z');
  });

  it('runs one due occurrence and advances nextRunAt before execution', async () => {
    const at = Date.parse('2026-07-19T09:00:00Z');
    let stored = schedule(at);
    let conversation: Conversation | undefined;
    const startRun = vi.fn(async (): Promise<RunView> => ({
      id: 'run-1',
      streamId: 'stream-1',
      idempotencyKey: 'key',
      conversationId: 'conversation-1',
      agentId: 'agent-1',
      connectionId: 'connection-1',
      model: 'model-1',
      status: 'queued',
      error: null,
      createdAt: at,
      updatedAt: at
    }));
    const service = new ScheduleService({
      listSchedules: async () => [stored],
      saveSchedule: async (value) => {
        stored = value;
      },
      getAgent: async () => agent(),
      getConversation: async () => conversation,
      saveConversation: async (value) => {
        conversation = value;
      },
      startRun,
      createId: () => 'conversation-1',
      now: () => at
    });

    await service.tick(at);
    expect(startRun).toHaveBeenCalledTimes(1);
    expect(startRun).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: `schedule-schedule-1-${at}`,
        toolMode: 'read-only'
      })
    );
    expect(stored.nextRunAt).toBeGreaterThan(at);
    expect(stored.currentRunId).toBe('run-1');
    await service.tick(at);
    expect(startRun).toHaveBeenCalledTimes(1);
  });

  it('records terminal events and isolates failed starts', async () => {
    const at = Date.parse('2026-07-19T09:00:00Z');
    let stored: AgentSchedule = {
      ...schedule(at),
      conversationId: 'conversation-1',
      currentRunId: 'run-1',
      lastRunStatus: 'running'
    };
    const onCompleted = vi.fn();
    const service = new ScheduleService({
      listSchedules: async () => [stored],
      saveSchedule: async (value) => {
        stored = value;
      },
      getAgent: async () => agent(),
      getConversation: async () => ({ id: 'conversation-1' }) as Conversation,
      saveConversation: async () => undefined,
      startRun: async () => {
        throw new Error('provider unavailable');
      },
      onCompleted,
      now: () => at
    });
    const event: RunEvent = {
      type: 'state',
      run: {
        id: 'run-1',
        streamId: 'stream-1',
        idempotencyKey: 'key',
        conversationId: 'conversation-1',
        agentId: 'agent-1',
        connectionId: 'connection-1',
        model: 'model-1',
        status: 'failed',
        error: 'provider unavailable',
        createdAt: at,
        updatedAt: at
      }
    };
    await service.handleRunEvent(event);
    expect(stored).toMatchObject({
      currentRunId: null,
      lastRunStatus: 'failed',
      lastError: 'provider unavailable'
    });
    expect(onCompleted).toHaveBeenCalledWith(stored, event);
  });

  it('correlates a terminal event that arrives before the run id is persisted', async () => {
    const at = Date.parse('2026-07-19T09:00:00Z');
    let stored: AgentSchedule = {
      ...schedule(at),
      conversationId: 'conversation-1',
      currentRunId: null,
      lastRunStatus: 'running'
    };
    const service = new ScheduleService({
      listSchedules: async () => [stored],
      saveSchedule: async (value) => {
        stored = value;
      },
      getAgent: async () => agent(),
      getConversation: async () => ({ id: 'conversation-1' }) as Conversation,
      saveConversation: async () => undefined,
      startRun: vi.fn(),
      now: () => at
    });
    await service.handleRunEvent({
      type: 'state',
      run: {
        id: 'fast-run',
        streamId: 'stream',
        idempotencyKey: 'key',
        conversationId: 'conversation-1',
        agentId: 'agent-1',
        connectionId: 'connection-1',
        model: 'model-1',
        status: 'completed',
        error: null,
        createdAt: at,
        updatedAt: at
      }
    });
    expect(stored).toMatchObject({ lastRunStatus: 'succeeded', currentRunId: null });
  });

  it('bounds due schedule bursts and leaves overflow due for the next tick', async () => {
    const at = Date.parse('2026-07-19T09:00:00Z');
    const schedules = Array.from({ length: 10 }, (_, index) => ({
      ...schedule(at),
      id: `schedule-${index}`
    }));
    const startRun = vi.fn(async (command): Promise<RunView> => ({
      id: command.idempotencyKey,
      streamId: command.idempotencyKey,
      idempotencyKey: command.idempotencyKey,
      conversationId: command.conversationId,
      agentId: command.agentId,
      connectionId: 'connection-1',
      model: 'model-1',
      status: 'queued',
      error: null,
      createdAt: at,
      updatedAt: at
    }));
    const service = new ScheduleService({
      listSchedules: async () => schedules,
      saveSchedule: async (value) => {
        const index = schedules.findIndex((item) => item.id === value.id);
        schedules[index] = value;
      },
      getAgent: async () => agent(),
      getConversation: async () => undefined,
      saveConversation: async () => undefined,
      startRun,
      maxConcurrent: 4,
      now: () => at
    });

    await service.tick(at);
    expect(startRun).toHaveBeenCalledTimes(4);
    expect(schedules.filter((item) => item.nextRunAt === at)).toHaveLength(6);
  });

  it('retries failed starts up to maxAttempts with distinct idempotency keys', async () => {
    const at = Date.parse('2026-07-19T09:00:00Z');
    let stored = { ...schedule(at), maxAttempts: 3 };
    const startRun = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary outage'))
      .mockResolvedValue({
        id: 'run-2',
        streamId: 'stream-2',
        idempotencyKey: 'key-2',
        conversationId: 'conversation-1',
        agentId: 'agent-1',
        connectionId: 'connection-1',
        model: 'model-1',
        status: 'queued',
        error: null,
        createdAt: at,
        updatedAt: at
      } satisfies RunView);
    const service = new ScheduleService({
      listSchedules: async () => [stored],
      saveSchedule: async (value) => {
        stored = value;
      },
      getAgent: async () => agent(),
      getConversation: async () => undefined,
      saveConversation: async () => undefined,
      startRun,
      createId: () => 'conversation-1',
      now: () => at
    });

    await service.tick(at);
    expect(startRun).toHaveBeenCalledTimes(2);
    expect(startRun.mock.calls.map(([command]) => command.idempotencyKey)).toEqual([
      `schedule-schedule-1-${at}-attempt-1`,
      `schedule-schedule-1-${at}-attempt-2`
    ]);
    expect(stored).toMatchObject({ currentRunId: 'run-2', currentAttempt: 2 });
  });
});

/**
 * Backlog coverage: US-1602 team heartbeat schedules.
 *
 * The token claim only holds if the scheduler starts an orchestrator run strictly when the
 * deterministic sweep says something needs attention, so these tests count `startRun` calls
 * rather than inspecting the digest a second time.
 */
describe('team heartbeat schedules (US-1602)', () => {
  const AT = Date.parse('2026-08-07T12:00:00Z');

  function teamSchedule(over: Partial<AgentSchedule> = {}): AgentSchedule {
    return { ...schedule(AT), target: 'team', prompt: '', ...over };
  }

  function digest(over: Partial<HeartbeatDigest> = {}): HeartbeatDigest {
    return {
      at: AT,
      sweptAgents: 4,
      reachableAgents: 4,
      truncated: false,
      findings: [],
      attention: 0,
      fingerprint: 'healthy',
      summary: 'Team heartbeat digest healthy\nNeeds attention: 0.',
      ...over
    };
  }

  function harness(
    sweepTeam: () => Promise<HeartbeatDigest>,
    over: Partial<AgentSchedule> = {}
  ): { service: ScheduleService; startRun: ReturnType<typeof vi.fn>; read: () => AgentSchedule } {
    let stored = teamSchedule(over);
    const startRun = vi.fn(async (): Promise<RunView> => ({
      id: 'run-1',
      streamId: 'stream-1',
      idempotencyKey: 'key',
      conversationId: 'conversation-1',
      agentId: 'agent-1',
      connectionId: 'connection-1',
      model: 'model-1',
      status: 'queued',
      error: null,
      createdAt: AT,
      updatedAt: AT
    }));
    const service = new ScheduleService({
      listSchedules: async () => [stored],
      saveSchedule: async (value) => {
        stored = value;
      },
      getAgent: async () => agent(),
      getConversation: async () => undefined,
      saveConversation: async () => undefined,
      startRun,
      sweepTeam,
      createId: () => 'conversation-1',
      now: () => AT
    });
    return { service, startRun, read: () => stored };
  }

  it('costs no tokens when the sweep finds nothing to escalate', async () => {
    const sweepTeam = vi.fn(async () => digest());
    const { service, startRun, read } = harness(sweepTeam);

    await service.tick(AT);

    expect(sweepTeam).toHaveBeenCalledTimes(1);
    expect(startRun).not.toHaveBeenCalled();
    expect(read()).toMatchObject({
      lastRunStatus: 'succeeded',
      lastSweepAt: AT,
      lastDigestFingerprint: 'healthy',
      currentRunId: null
    });
    expect(read().nextRunAt).toBeGreaterThan(AT);
  });

  it('does not escalate again when the sweep result is unchanged', async () => {
    const sweepTeam = vi.fn(async () =>
      digest({ attention: 2, fingerprint: 'a1b2c3d4', summary: 'two stalled' })
    );
    const { service, startRun } = harness(sweepTeam, { lastDigestFingerprint: 'a1b2c3d4' });

    await service.tick(AT);

    expect(startRun).not.toHaveBeenCalled();
  });

  it('escalates to the orchestrator only on a new attention result', async () => {
    const summary = 'Team heartbeat digest a1b2c3d4\nFAILED (1):\n- Lead: Task "x" failed: boom';
    const sweepTeam = vi.fn(async () => digest({ attention: 1, fingerprint: 'a1b2c3d4', summary }));
    const { service, startRun, read } = harness(sweepTeam);

    await service.tick(AT);

    expect(startRun).toHaveBeenCalledTimes(1);
    const [command] = startRun.mock.calls[0] as [
      { userContent: string; toolMode?: string; agentId: string }
    ];
    // The digest is delivered as the user turn, framed as untrusted data.
    expect(command.userContent).toBe(heartbeatPrompt(digest({ attention: 1, summary })));
    expect(command.userContent).toContain(summary);
    expect(command.toolMode).toBe('read-only');
    expect(read()).toMatchObject({ lastDigestFingerprint: 'a1b2c3d4', lastDigestSummary: summary });
  });

  it('writes escalations to a heartbeat thread kept out of ordinary history', async () => {
    let conversation: Conversation | undefined;
    let stored = teamSchedule();
    const service = new ScheduleService({
      listSchedules: async () => [stored],
      saveSchedule: async (value) => {
        stored = value;
      },
      getAgent: async () => agent(),
      getConversation: async () => undefined,
      saveConversation: async (value) => {
        conversation = value;
      },
      startRun: async () => ({
        id: 'run-1',
        streamId: 'stream-1',
        idempotencyKey: 'key',
        conversationId: 'conversation-1',
        agentId: 'agent-1',
        connectionId: 'connection-1',
        model: 'model-1',
        status: 'queued',
        error: null,
        createdAt: AT,
        updatedAt: AT
      }),
      sweepTeam: async () => digest({ attention: 1, fingerprint: 'a1b2c3d4' }),
      createId: () => 'conversation-1',
      now: () => AT
    });

    await service.tick(AT);

    expect(conversation).toMatchObject({ threadType: 'heartbeat', agentId: 'agent-1' });
    expect(conversation?.title).toContain('Heartbeat');
  });

  it('isolates a failing sweep and retries inside the attempt budget', async () => {
    const sweepTeam = vi
      .fn<() => Promise<HeartbeatDigest>>()
      .mockRejectedValueOnce(new Error('task board unavailable'))
      .mockResolvedValue(digest());
    const { service, startRun, read } = harness(sweepTeam, { maxAttempts: 2 });

    await service.tick(AT);

    expect(sweepTeam).toHaveBeenCalledTimes(2);
    expect(startRun).not.toHaveBeenCalled();
    // The retry succeeded, so the schedule is healthy again rather than stuck failed.
    expect(read().lastRunStatus).toBe('succeeded');
  });

  it('reports a sweep failure that exhausts the attempt budget without wedging the schedule', async () => {
    const sweepTeam = vi.fn(async (): Promise<HeartbeatDigest> => {
      throw new Error('task board unavailable');
    });
    const { service, read } = harness(sweepTeam);

    await expect(service.runNow('schedule-1')).rejects.toThrow('task board unavailable');
    expect(read()).toMatchObject({
      lastRunStatus: 'failed',
      lastError: 'task board unavailable',
      currentRunId: null
    });
    // The guard was released, so the next occurrence is not blocked by the failed one.
    await expect(service.runNow('schedule-1')).rejects.toThrow('task board unavailable');
  });

  it('skips an overrunning sweep rather than overlapping it', async () => {
    let release: (value: HeartbeatDigest) => void = () => {};
    const pending = new Promise<HeartbeatDigest>((resolve) => {
      release = resolve;
    });
    const sweepTeam = vi.fn(() => pending);
    const { service } = harness(sweepTeam);

    const first = service.tick(AT);
    await service.tick(AT);

    expect(sweepTeam).toHaveBeenCalledTimes(1);
    release(digest());
    await first;
    expect(sweepTeam).toHaveBeenCalledTimes(1);
  });

  it('refuses a team schedule when no sweep is wired up', async () => {
    let stored = teamSchedule();
    const service = new ScheduleService({
      listSchedules: async () => [stored],
      saveSchedule: async (value) => {
        stored = value;
      },
      getAgent: async () => agent(),
      getConversation: async () => undefined,
      saveConversation: async () => undefined,
      startRun: vi.fn(),
      now: () => AT
    });

    await expect(service.runNow('schedule-1')).rejects.toThrow(/not available/);
  });
});
