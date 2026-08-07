import { randomUUID } from 'crypto';
import { CronExpressionParser } from 'cron-parser';
import type { AgentConfig, AgentSchedule, Conversation, RunEvent, RunView } from '@shared/types';
import { isValidTimeZone, SCHEDULE_PREVIEW_COUNT } from '@shared/cronRecurrence';
import { heartbeatPrompt, type HeartbeatDigest } from './teamHeartbeat';

export interface ScheduleServiceDeps {
  listSchedules: () => Promise<AgentSchedule[]>;
  saveSchedule: (schedule: AgentSchedule) => Promise<unknown>;
  getAgent: (id: string) => Promise<AgentConfig | undefined>;
  getConversation: (id: string) => Promise<Conversation | undefined>;
  saveConversation: (conversation: Conversation) => Promise<unknown>;
  startRun: (command: {
    conversationId: string;
    agentId: string;
    userContent: string;
    idempotencyKey: string;
    toolMode?: 'read-only';
  }) => Promise<RunView>;
  /**
   * Deterministic team sweep for `target: 'team'` schedules (US-1602). It reads durable
   * state only; it has no provider dependency, so it cannot make a model call per agent.
   */
  sweepTeam?: () => Promise<HeartbeatDigest>;
  onCompleted?: (schedule: AgentSchedule, event: RunEvent) => Promise<void>;
  maxConcurrent?: number;
  createId?: () => string;
  now?: () => number;
}

/** Longest error text stored on a schedule, so a provider blob cannot bloat the store. */
const MAX_SCHEDULE_ERROR_CHARS = 2_000;

export function nextScheduleRun(cron: string, timeZone: string, after: number): number {
  try {
    return CronExpressionParser.parse(cron, {
      currentDate: new Date(after),
      tz: timeZone || 'UTC'
    })
      .next()
      .getTime();
  } catch (error) {
    throw new Error(`Invalid schedule: ${(error as Error).message}`);
  }
}

/**
 * Next `count` occurrences, used by the save-time preview (US-1601).
 *
 * Time zone is validated up front so an unusable zone reports a clear error instead of
 * silently resolving to UTC and previewing times the schedule will never fire at.
 */
export function nextScheduleRuns(
  cron: string,
  timeZone: string,
  after: number,
  count = SCHEDULE_PREVIEW_COUNT
): number[] {
  const zone = timeZone || 'UTC';
  if (!isValidTimeZone(zone)) throw new Error(`Invalid schedule: unknown time zone ${zone}.`);
  const total = Math.max(1, Math.min(Math.trunc(count), 10));
  try {
    const iterator = CronExpressionParser.parse(cron, { currentDate: new Date(after), tz: zone });
    const occurrences: number[] = [];
    for (let index = 0; index < total; index += 1) occurrences.push(iterator.next().getTime());
    return occurrences;
  } catch (error) {
    throw new Error(`Invalid schedule: ${(error as Error).message}`);
  }
}

export class ScheduleService {
  private readonly activeScheduleIds = new Set<string>();
  private readonly createId: () => string;
  private readonly now: () => number;
  private readonly maxConcurrent: number;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: ScheduleServiceDeps) {
    this.createId = deps.createId ?? randomUUID;
    this.now = deps.now ?? Date.now;
    this.maxConcurrent = Math.max(1, Math.trunc(deps.maxConcurrent ?? 4));
  }

  start(intervalMs = 30_000): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(at = this.now()): Promise<void> {
    const schedules = await this.deps.listSchedules();
    const available = Math.max(0, this.maxConcurrent - this.activeScheduleIds.size);
    const due = schedules
      .filter(
        (schedule) =>
          schedule.enabled && schedule.nextRunAt <= at && !this.activeScheduleIds.has(schedule.id)
      )
      .sort((left, right) => left.nextRunAt - right.nextRunAt)
      .slice(0, available);
    await Promise.allSettled(due.map((schedule) => this.execute(schedule, at)));
  }

  async runNow(scheduleId: string): Promise<RunView | null> {
    const schedule = (await this.deps.listSchedules()).find((item) => item.id === scheduleId);
    if (!schedule) throw new Error('Schedule not found.');
    if (this.activeScheduleIds.has(schedule.id)) throw new Error('Schedule is already running.');
    return this.execute(schedule, this.now(), true);
  }

  async handleRunEvent(event: RunEvent): Promise<void> {
    if (event.type !== 'state' || !['completed', 'failed', 'cancelled'].includes(event.run.status))
      return;
    const schedules = await this.deps.listSchedules();
    const schedule = schedules.find(
      (item) =>
        item.currentRunId === event.run.id ||
        (item.conversationId === event.run.conversationId && item.lastRunStatus === 'running')
    );
    if (!schedule) return;
    const attempt = schedule.currentAttempt ?? 1;
    if (event.run.status === 'failed' && attempt < schedule.maxAttempts) {
      const retry = {
        ...schedule,
        currentRunId: null,
        lastError: event.run.error,
        updatedAt: this.now()
      };
      await this.deps.saveSchedule(retry);
      this.activeScheduleIds.delete(schedule.id);
      await this.execute(retry, this.now(), false, attempt + 1);
      return;
    }
    const updated: AgentSchedule = {
      ...schedule,
      currentRunId: null,
      lastRunStatus:
        event.run.status === 'completed'
          ? 'succeeded'
          : event.run.status === 'cancelled'
            ? 'cancelled'
            : 'failed',
      lastError: event.run.status === 'completed' ? null : event.run.error,
      currentAttempt: 0,
      updatedAt: this.now()
    };
    await this.deps.saveSchedule(updated);
    this.activeScheduleIds.delete(schedule.id);
    await this.deps.onCompleted?.(updated, event);
  }

  private async execute(
    schedule: AgentSchedule,
    at: number,
    manual = false,
    attempt = 1
  ): Promise<RunView | null> {
    this.activeScheduleIds.add(schedule.id);
    const agent = await this.deps.getAgent(schedule.agentId);
    if (!agent) {
      this.activeScheduleIds.delete(schedule.id);
      throw new Error('Scheduled agent not found.');
    }
    if (!agent.connectionId || !agent.model) {
      this.activeScheduleIds.delete(schedule.id);
      throw new Error('Configure the scheduled agent model first.');
    }

    const occurrence = attempt > 1 ? schedule.lastRunAt || at : schedule.nextRunAt || at;
    const advancedNextRunAt =
      attempt > 1
        ? schedule.nextRunAt
        : nextScheduleRun(schedule.cron, schedule.timeZone, Math.max(at, occurrence));

    // Team heartbeat: sweep durable state first, and only spend orchestrator tokens when
    // the sweep found something new that needs attention (US-1602).
    let digest: HeartbeatDigest | null = null;
    if (schedule.target === 'team') {
      if (!this.deps.sweepTeam) {
        this.activeScheduleIds.delete(schedule.id);
        throw new Error('Team heartbeat sweeps are not available.');
      }
      try {
        digest = await this.deps.sweepTeam();
      } catch (error) {
        return this.recordFailure(schedule, error, manual, attempt);
      }
      const unchanged = digest.fingerprint === (schedule.lastDigestFingerprint ?? null);
      if (digest.attention === 0 || unchanged) {
        await this.deps.saveSchedule({
          ...schedule,
          nextRunAt: advancedNextRunAt,
          lastRunAt: at,
          lastRunStatus: 'succeeded',
          lastError: null,
          currentRunId: null,
          currentAttempt: 0,
          lastSweepAt: at,
          lastDigestFingerprint: digest.fingerprint,
          lastDigestSummary: digest.summary,
          updatedAt: at
        });
        this.activeScheduleIds.delete(schedule.id);
        return null;
      }
    }

    let conversationId = schedule.conversationId;
    if (!conversationId || !(await this.deps.getConversation(conversationId))) {
      conversationId = this.createId();
      await this.deps.saveConversation({
        id: conversationId,
        title: digest ? `Heartbeat · ${schedule.name}` : `Schedule · ${schedule.name}`,
        // A heartbeat thread is attributable to its orchestrator but is kept out of the
        // ordinary conversation list, so a 30-minute sweep does not bury real threads.
        ...(digest ? { threadType: 'heartbeat' as const, agentId: agent.id } : {}),
        connectionId: agent.connectionId,
        model: agent.model,
        messages: [],
        createdAt: at,
        updatedAt: at
      });
    }

    const pending: AgentSchedule = {
      ...schedule,
      conversationId,
      nextRunAt: advancedNextRunAt,
      lastRunAt: attempt > 1 ? schedule.lastRunAt : at,
      lastRunStatus: 'running',
      lastError: null,
      currentRunId: null,
      currentAttempt: attempt,
      ...(digest
        ? {
            lastSweepAt: at,
            lastDigestFingerprint: digest.fingerprint,
            lastDigestSummary: digest.summary
          }
        : {}),
      updatedAt: at
    };
    await this.deps.saveSchedule(pending);
    try {
      const run = await this.deps.startRun({
        conversationId,
        agentId: agent.id,
        userContent: digest ? heartbeatPrompt(digest) : schedule.prompt,
        // A heartbeat only reports and delegates; it never needs a mutating tool.
        ...(digest || schedule.toolMode ? { toolMode: 'read-only' as const } : {}),
        idempotencyKey: `schedule-${schedule.id}-${manual ? `manual-${at}` : occurrence}${
          schedule.maxAttempts > 1 ? `-attempt-${attempt}` : ''
        }`
      });
      const latest = (await this.deps.listSchedules()).find((item) => item.id === schedule.id);
      if (latest?.lastRunStatus === 'running') {
        await this.deps.saveSchedule({ ...latest, currentRunId: run.id, updatedAt: this.now() });
      }
      return run;
    } catch (error) {
      return this.recordFailure(pending, error, manual, attempt);
    }
  }

  /**
   * Marks the schedule failed and retries inside the schedule's existing attempt budget.
   * Shared by the sweep and the run-start paths so both honour the same budget.
   */
  private async recordFailure(
    schedule: AgentSchedule,
    error: unknown,
    manual: boolean,
    attempt: number
  ): Promise<RunView | null> {
    const latest =
      (await this.deps.listSchedules()).find((item) => item.id === schedule.id) ?? schedule;
    await this.deps.saveSchedule({
      ...latest,
      currentRunId: null,
      lastRunStatus: 'failed',
      lastError: (error as Error).message.slice(0, MAX_SCHEDULE_ERROR_CHARS),
      updatedAt: this.now()
    });
    this.activeScheduleIds.delete(schedule.id);
    if (attempt < schedule.maxAttempts) {
      return this.execute(schedule, this.now(), manual, attempt + 1);
    }
    throw error;
  }
}
