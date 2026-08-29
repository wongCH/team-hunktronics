import { describe, expect, it } from 'vitest';
import type { AgentSchedule } from './types';
import {
  createJenniferHeartbeatSchedule,
  createWorkIqMcpServer,
  isOfficialWorkIqServer,
  isWorkIqMcpServer,
  isWorkIqReadOnlyTool,
  JENNIFER_HEARTBEAT_CRON,
  JENNIFER_HEARTBEAT_ID,
  JENNIFER_HEARTBEAT_PROMPT
} from './jenniferHeartbeat';

describe('createJenniferHeartbeatSchedule', () => {
  it('creates a 30-minute all-skill MCP and delegation heartbeat', () => {
    const heartbeat = createJenniferHeartbeatSchedule({
      agentId: 'jennifer',
      timeZone: 'Asia/Singapore',
      now: 100
    });

    expect(heartbeat).toMatchObject({
      id: JENNIFER_HEARTBEAT_ID,
      agentId: 'jennifer',
      cron: JENNIFER_HEARTBEAT_CRON,
      timeZone: 'Asia/Singapore',
      enabled: true,
      maxAttempts: 2,
      nextRunAt: 100
    });
    expect(JENNIFER_HEARTBEAT_PROMPT).toContain('Apply every skill assigned to you');
    expect(JENNIFER_HEARTBEAT_PROMPT).toContain('Microsoft Teams');
    expect(JENNIFER_HEARTBEAT_PROMPT).toContain('best-matched direct report');
    expect(JENNIFER_HEARTBEAT_PROMPT).toContain('read-only');
  });

  it('preserves execution history when setup updates an existing heartbeat', () => {
    const existing = {
      ...createJenniferHeartbeatSchedule({
        agentId: 'old-agent',
        timeZone: 'UTC',
        now: 100
      }),
      id: 'existing-heartbeat',
      enabled: false,
      lastRunAt: 90,
      lastRunStatus: 'succeeded' as const,
      conversationId: 'conversation-1',
      createdAt: 50
    } satisfies AgentSchedule;

    expect(
      createJenniferHeartbeatSchedule({
        agentId: 'jennifer',
        timeZone: 'Asia/Singapore',
        existing,
        now: 200
      })
    ).toMatchObject({
      id: 'existing-heartbeat',
      agentId: 'jennifer',
      enabled: true,
      lastRunAt: 90,
      lastRunStatus: 'succeeded',
      conversationId: 'conversation-1',
      createdAt: 50,
      updatedAt: 200
    });
  });
});

describe('Microsoft Work IQ heartbeat MCP preset', () => {
  it('creates the official stdio command and recognizes existing configurations', () => {
    const server = createWorkIqMcpServer(100);
    expect(server).toMatchObject({
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@microsoft/workiq', 'mcp'],
      enabled: true,
      createdAt: 100
    });
    expect(isWorkIqMcpServer(server)).toBe(true);
    expect(isOfficialWorkIqServer(server)).toBe(true);
    expect(isWorkIqReadOnlyTool('ask')).toBe(true);
    expect(isWorkIqReadOnlyTool('fetch_work_iq')).toBe(true);
    // `retrieve` reads work content like `fetch` does; without it every heartbeat stalls on
    // an approval that expires after 15 minutes.
    expect(isWorkIqReadOnlyTool('retrieve')).toBe(true);
    expect(isWorkIqReadOnlyTool('create_entity_work_iq')).toBe(false);
    // The mutating half of the same server must stay gated.
    for (const tool of ['do_action', 'update_entity', 'create_entity', 'delete_entity']) {
      expect(isWorkIqReadOnlyTool(tool)).toBe(false);
    }
    expect(server.tools).not.toContain('*');
    expect(server.tools).not.toContain('delete_entity_work_iq');
    expect(
      isWorkIqMcpServer({
        ...server,
        label: 'Corporate M365',
        command: 'workiq',
        args: []
      })
    ).toBe(false);
    expect(isOfficialWorkIqServer({ ...server, command: 'custom-workiq' })).toBe(false);
  });
});
