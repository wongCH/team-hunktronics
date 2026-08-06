import type { AgentSchedule } from './types';

export const JENNIFER_HEARTBEAT_ID = 'jennifer-30-minute-heartbeat';
export const JENNIFER_HEARTBEAT_NAME = 'Jennifer 30-minute heartbeat';
export const JENNIFER_HEARTBEAT_CRON = '*/30 * * * *';

export const JENNIFER_HEARTBEAT_PROMPT = `Run the 30-minute operations heartbeat.

1. Apply every skill assigned to you in its configured order.
2. Before delegating, use the available read-only MCP and Projects tools to check changes since the previous successful heartbeat across every source:
   - email, including urgent or unanswered messages;
   - Microsoft Teams chats, channels, and mentions;
   - calendar meetings, changes, transcripts, decisions, and action items;
   - project-management updates, blockers, deadlines, and the local Projects board.
3. Correlate and deduplicate the findings. Identify urgency, owner, deadline, decision needed, and customer or project impact. Report unavailable sources instead of guessing.
4. Pass each concrete follow-up to the best-matched direct report through the internal delegation transport. Include the source context, priority, deadline, and expected output. Do not delegate informational noise.
5. Finish with a concise heartbeat summary: urgent items, delegated work, items to watch, and unavailable sources.

This heartbeat is read-only. Use only read, list, get, search, query, or fetch operations. Never send or post messages, reply to email, edit or delete data, change meetings, or mutate an external project system.`;

export function createJenniferHeartbeatSchedule(input: {
  agentId: string;
  timeZone: string;
  existing?: AgentSchedule;
  now?: number;
}): AgentSchedule {
  const now = input.now ?? Date.now();
  const existing = input.existing;
  return {
    id: existing?.id ?? JENNIFER_HEARTBEAT_ID,
    name: JENNIFER_HEARTBEAT_NAME,
    agentId: input.agentId,
    prompt: JENNIFER_HEARTBEAT_PROMPT,
    cron: JENNIFER_HEARTBEAT_CRON,
    timeZone: input.timeZone || 'UTC',
    enabled: true,
    maxAttempts: existing?.maxAttempts ?? 2,
    nextRunAt: now,
    lastRunAt: existing?.lastRunAt ?? null,
    lastRunStatus: existing?.lastRunStatus ?? 'idle',
    lastError: existing?.lastError ?? null,
    conversationId: existing?.conversationId ?? null,
    currentRunId: existing?.currentRunId ?? null,
    currentAttempt: existing?.currentAttempt ?? 0,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now
  };
}