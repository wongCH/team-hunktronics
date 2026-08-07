import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import type {
  AgentConfig,
  ChatMessage,
  ConnectionConfig,
  Conversation,
  McpToolDescriptor,
  RunContextSnapshot,
  RunEvent,
  RunView
} from '@shared/types';
import { RunService, mcpInstructions, parseMcpCallRequest, type RunExecution } from './runService';

function conversation(): Conversation {
  return {
    id: 'conversation-1',
    title: 'Existing chat',
    connectionId: 'connection-1',
    model: 'model-1',
    messages: [
      { role: 'user', content: 'Earlier question' },
      { role: 'assistant', content: 'Earlier answer' }
    ],
    createdAt: 1,
    updatedAt: 1
  };
}

function connection(): ConnectionConfig {
  return {
    id: 'connection-1',
    providerType: 'openai',
    label: 'Provider',
    hasKey: true,
    createdAt: 1,
    updatedAt: 1
  };
}

function agent(): AgentConfig {
  return {
    id: 'agent-1',
    name: 'Researcher',
    title: 'Research specialist',
    role: 'specialist',
    reportsTo: null,
    connectionId: 'connection-1',
    model: 'model-1',
    soul: 'Stay focused on verified evidence.',
    tools: ['web-search'],
    skills: ['research'],
    autonomy: 'draft',
    delegatesTo: [],
    createdAt: 1,
    updatedAt: 1
  };
}

describe('parseMcpCallRequest', () => {
  const envelope =
    '<mcp-call>{"calls":[{"serverId":"s1","tool":"fetch","arguments":{"a":1}}]}</mcp-call>';

  it('returns none for an ordinary answer', () => {
    expect(parseMcpCallRequest('Here are your three latest emails.')).toEqual({ kind: 'none' });
  });

  it('extracts an envelope surrounded by prose', () => {
    const parsed = parseMcpCallRequest(`Let me look.\n\n${envelope}\n\nOne moment.`);
    expect(parsed).toEqual({
      kind: 'calls',
      calls: [{ serverId: 's1', tool: 'fetch', arguments: { a: 1 } }],
      prose: 'Let me look.\n\nOne moment.'
    });
  });

  it('tolerates a markdown code fence inside the envelope', () => {
    const parsed = parseMcpCallRequest(
      '<mcp-call>\n```json\n{"calls":[{"serverId":"s1","tool":"fetch"}]}\n```\n</mcp-call>'
    );
    expect(parsed).toMatchObject({ kind: 'calls', calls: [{ serverId: 's1', tool: 'fetch' }] });
  });

  it('parses arguments supplied as a JSON string', () => {
    const parsed = parseMcpCallRequest(
      '<mcp-call>{"calls":[{"serverId":"s1","tool":"fetch","arguments":"{\\"q\\":2}"}]}</mcp-call>'
    );
    expect(parsed).toMatchObject({ kind: 'calls', calls: [{ arguments: { q: 2 } }] });
  });

  it('ignores unknown sibling keys rather than rejecting the envelope', () => {
    const parsed = parseMcpCallRequest(
      '<mcp-call>{"reason":"checking mail","calls":[{"serverId":"s1","tool":"fetch"}]}</mcp-call>'
    );
    expect(parsed.kind).toBe('calls');
  });

  it.each([
    ['<mcp-call>{"calls":[{"serverId":"s1","tool":"fetch"}]}', 'cut off'],
    ['<mcp-call>{ nope }</mcp-call>', 'valid JSON'],
    ['<mcp-call>{"calls":[]}</mcp-call>', 'empty'],
    ['<mcp-call>{"tools":[]}</mcp-call>', '"calls" array'],
    ['<mcp-call>{"calls":[{"serverId":"s1"}]}</mcp-call>', '"tool" name']
  ])('reports %s as recoverable rather than throwing', (input, fragment) => {
    const parsed = parseMcpCallRequest(input);
    expect(parsed.kind).toBe('invalid');
    expect(parsed.kind === 'invalid' && parsed.message).toContain(fragment);
  });

  it('rejects more calls than the per-round cap', () => {
    const calls = Array.from({ length: 4 }, () => ({ serverId: 's1', tool: 'fetch' }));
    const parsed = parseMcpCallRequest(`<mcp-call>${JSON.stringify({ calls })}</mcp-call>`);
    expect(parsed.kind).toBe('invalid');
  });
});

describe('RunService', () => {
  it('loads authoritative history and agent identity before provider execution', async () => {
    const saved: Conversation[] = [];
    const events: RunEvent[] = [];
    let execution: RunExecution | undefined;
    const service = new RunService({
      getConversation: async () => conversation(),
      saveConversation: async (value) => saved.push(structuredClone(value)),
      getAgent: async () => agent(),
      listAgents: async () => [agent()],
      getConnection: async () => connection(),
      getDefaultTarget: async () => ({ connectionId: null, model: null }),
      getMemory: async () => ({ teamMemory: '', agentMemory: '' }),
      getSkills: async () => [{ name: 'Research', instructions: 'Cite primary sources.' }],
      execute: async (value) => {
        execution = value;
        value.onChunk('Verified response');
      },
      onEvent: (event) => events.push(event),
      createId: vi.fn().mockReturnValueOnce('run-1').mockReturnValueOnce('stream-1'),
      now: vi.fn().mockReturnValueOnce(10).mockReturnValueOnce(11).mockReturnValueOnce(12)
    });

    const view = await service.start({
      conversationId: 'conversation-1',
      agentId: 'agent-1',
      userContent: 'New question',
      idempotencyKey: 'request-1'
    });

    await vi.waitFor(() => expect(events.at(-1)?.run.status).toBe('completed'));
    expect(view).toEqual({
      id: 'run-1',
      streamId: 'stream-1',
      idempotencyKey: 'request-1',
      conversationId: 'conversation-1',
      agentId: 'agent-1',
      parentRunId: null,
      rootRunId: 'run-1',
      depth: 0,
      connectionId: 'connection-1',
      model: 'model-1',
      status: 'queued',
      error: null,
      createdAt: 10,
      updatedAt: 10
    });
    expect(execution?.messages).toEqual<ChatMessage[]>([
      { role: 'system', content: 'Stay focused on verified evidence.' },
      {
        role: 'system',
        content:
          '## Runtime authorization\nAutonomy mode: draft\nGranted external tool IDs: web-search\nThis run supports text generation and internal delegation only. It cannot execute external tools or MCP calls. Do not claim an external action occurred. Any future external action must be separately authorized for this agent by the ToolPolicyBroker.'
      },
      {
        role: 'system',
        content: '## Assigned Skills\n### Research\nCite primary sources.'
      },
      { role: 'user', content: 'Earlier question' },
      { role: 'assistant', content: 'Earlier answer' },
      { role: 'user', content: 'New question' }
    ]);
    expect(
      events.filter((event) => event.type === 'state').map((event) => event.run.status)
    ).toEqual(['queued', 'running', 'completed']);
    expect(saved.at(-1)?.messages.at(-1)).toEqual({
      role: 'assistant',
      content: 'Verified response'
    });
    expect(JSON.stringify(view)).not.toContain('secret');
  });

  it('cancels an active provider execution and records a terminal state', async () => {
    const events: RunEvent[] = [];
    const service = new RunService({
      getConversation: async () => conversation(),
      saveConversation: async () => undefined,
      getAgent: async () => undefined,
      listAgents: async () => [],
      getConnection: async () => connection(),
      getDefaultTarget: async () => ({ connectionId: null, model: null }),
      getMemory: async () => ({ teamMemory: '', agentMemory: '' }),
      getSkills: async () => [],
      execute: ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        }),
      onEvent: (event) => events.push(event),
      createId: vi.fn().mockReturnValueOnce('run-2').mockReturnValueOnce('stream-2')
    });

    const run = await service.start({
      conversationId: 'conversation-1',
      userContent: 'Long request',
      idempotencyKey: 'request-2'
    });
    expect(service.cancel(run.id)).toBe(true);

    await vi.waitFor(() => expect(events.at(-1)?.run.status).toBe('cancelled'));
    expect(events.at(-1)?.run.error).toBe('Generation stopped.');
    expect(service.cancel(run.id)).toBe(false);
  });

  it('lists concurrent active agent runs until each reaches a terminal state', async () => {
    const completions = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
    const service = new RunService({
      getConversation: async () => conversation(),
      saveConversation: async () => undefined,
      getAgent: async (id) => ({ ...agent(), id }),
      listAgents: async () => [],
      getConnection: async () => connection(),
      getDefaultTarget: async () => ({ connectionId: null, model: null }),
      getMemory: async () => ({ teamMemory: '', agentMemory: '' }),
      getSkills: async () => [],
      execute: ({ run }) =>
        new Promise<void>((resolve, reject) => {
          completions.set(run.agentId!, { resolve, reject });
        }),
      onEvent: () => undefined,
      createId: vi
        .fn()
        .mockReturnValueOnce('run-a')
        .mockReturnValueOnce('stream-a')
        .mockReturnValueOnce('run-b')
        .mockReturnValueOnce('stream-b')
    });

    await service.start({
      conversationId: 'conversation-1',
      agentId: 'agent-a',
      userContent: 'First task',
      idempotencyKey: 'request-a'
    });
    await service.start({
      conversationId: 'conversation-1',
      agentId: 'agent-b',
      userContent: 'Second task',
      idempotencyKey: 'request-b'
    });

    expect(
      service
        .listActive()
        .map((run) => run.agentId)
        .sort()
    ).toEqual(['agent-a', 'agent-b']);

    completions.get('agent-a')!.resolve();
    await vi.waitFor(() =>
      expect(service.listActive().map((run) => run.agentId)).toEqual(['agent-b'])
    );

    completions.get('agent-b')!.reject(new Error('Provider failed.'));
    await vi.waitFor(() => expect(service.listActive()).toEqual([]));
  });

  it('reports queued setup work and removes it when setup fails', async () => {
    const events: RunEvent[] = [];
    let rejectMemory!: (error: Error) => void;
    const service = new RunService({
      getConversation: async () => conversation(),
      saveConversation: async () => undefined,
      getAgent: async () => agent(),
      listAgents: async () => [agent()],
      getConnection: async () => connection(),
      getDefaultTarget: async () => ({ connectionId: null, model: null }),
      getMemory: () =>
        new Promise((_resolve, reject) => {
          rejectMemory = reject;
        }),
      getSkills: async () => [],
      execute: async () => undefined,
      onEvent: (event) => events.push(event),
      createId: vi.fn().mockReturnValueOnce('run-setup').mockReturnValueOnce('stream-setup')
    });

    const start = service.start({
      conversationId: 'conversation-1',
      agentId: 'agent-1',
      userContent: 'Prepare this task',
      idempotencyKey: 'request-setup'
    });
    const failed = expect(start).rejects.toThrow('Memory unavailable.');
    await vi.waitFor(() => expect(service.listActive()[0]?.status).toBe('queued'));

    rejectMemory(new Error('Memory unavailable.'));
    await failed;

    expect(service.listActive()).toEqual([]);
    expect(events.at(-1)?.run).toMatchObject({ status: 'failed', error: 'Memory unavailable.' });
  });

  it('rejects unknown conversations before executing', async () => {
    const execute = vi.fn();
    const service = new RunService({
      getConversation: async () => undefined,
      saveConversation: async () => undefined,
      getAgent: async () => undefined,
      listAgents: async () => [],
      getConnection: async () => undefined,
      getDefaultTarget: async () => ({ connectionId: null, model: null }),
      getMemory: async () => ({ teamMemory: '', agentMemory: '' }),
      getSkills: async () => [],
      execute,
      onEvent: () => undefined
    });

    await expect(
      service.start({
        conversationId: 'missing',
        userContent: 'Hello',
        idempotencyKey: 'request-3'
      })
    ).rejects.toThrow('Conversation not found.');
    expect(execute).not.toHaveBeenCalled();
  });

  it('returns the latest lifecycle state for a duplicate idempotency key', async () => {
    const service = new RunService({
      getConversation: async () => conversation(),
      saveConversation: async () => undefined,
      getAgent: async () => undefined,
      listAgents: async () => [],
      getConnection: async () => connection(),
      getDefaultTarget: async () => ({ connectionId: null, model: null }),
      getMemory: async () => ({ teamMemory: '', agentMemory: '' }),
      getSkills: async () => [],
      execute: async ({ onChunk }) => onChunk('Done'),
      onEvent: () => undefined,
      createId: vi
        .fn()
        .mockReturnValueOnce('run-idempotent')
        .mockReturnValueOnce('stream-idempotent')
    });
    const command = {
      conversationId: 'conversation-1',
      userContent: 'Do this once',
      idempotencyKey: 'same-request'
    };
    await service.start(command);
    await vi.waitFor(async () => {
      expect((await service.start(command)).status).toBe('completed');
    });
  });

  it('runs a direct report and returns its output to the orchestrator for synthesis', async () => {
    const parent = {
      ...agent(),
      id: 'orchestrator',
      name: 'Orchestrator',
      role: 'orchestrator' as const,
      autonomy: 'autonomous' as const,
      delegatesTo: ['researcher']
    };
    const child = {
      ...agent(),
      id: 'researcher',
      reportsTo: parent.id,
      connectionId: 'connection-2',
      model: 'model-2',
      soul: 'Cloud: Azure & AWS architecture, networking, IAM, security, cost, and resilience.',
      skills: ['research']
    };
    const conversations = new Map([[conversation().id, conversation()]]);
    const executions: RunExecution[] = [];
    const events: RunEvent[] = [];
    const service = new RunService({
      getConversation: async (id) => conversations.get(id),
      saveConversation: async (value) => conversations.set(value.id, structuredClone(value)),
      getAgent: async (id) => [parent, child].find((candidate) => candidate.id === id),
      listAgents: async () => [parent, child],
      getConnection: async (id) => ({ ...connection(), id, label: id }),
      getDefaultTarget: async () => ({ connectionId: null, model: null }),
      getMemory: async (id) => ({
        teamMemory: 'Shared operating context.',
        agentMemory: id === child.id ? 'Child-specific memory.' : 'Parent-specific memory.'
      }),
      getSkills: async (ids) => ids.map((id) => ({ name: id, instructions: `${id} instructions` })),
      execute: async (execution) => {
        executions.push(execution);
        if (execution.run.agentId === child.id) {
          execution.onChunk('Primary-source finding');
        } else if (executions.filter((item) => item.run.agentId === parent.id).length === 1) {
          execution.onChunk(
            '<delegation-request>{"requests":[{"agentId":"researcher","task":"Find evidence"}]}</delegation-request>'
          );
        } else {
          execution.onChunk('Synthesized answer');
        }
      },
      onEvent: (event) => events.push(event),
      createId: vi
        .fn()
        .mockReturnValueOnce('parent-run')
        .mockReturnValueOnce('parent-stream')
        .mockReturnValueOnce('child-conversation')
        .mockReturnValueOnce('child-run')
        .mockReturnValueOnce('child-stream')
    });

    const run = await service.start({
      conversationId: conversation().id,
      agentId: parent.id,
      userContent: 'Ask a report for evidence and summarize it.',
      idempotencyKey: 'delegation-request'
    });

    await vi.waitFor(() =>
      expect(
        events.find((event) => event.run.id === run.id && event.run.status === 'completed')
      ).toBeTruthy()
    );
    expect(executions.map((execution) => execution.run.agentId)).toEqual([
      parent.id,
      child.id,
      parent.id
    ]);
    expect(
      executions[0].messages.find((message) =>
        message.content.includes('## Internal delegation transport')
      )?.content
    ).toContain(
      "As the orchestrator, delegate when a user's request materially matches a direct report's role or capabilities."
    );
    expect(
      executions[0].messages.find((message) =>
        message.content.includes('## Internal delegation transport')
      )?.content
    ).toContain(
      '"capabilities":"Cloud: Azure & AWS architecture, networking, IAM, security, cost, and resilience."'
    );
    expect(executions[1].messages).toContainEqual({
      role: 'system',
      content: child.soul
    });
    expect(
      executions[1].messages.some(
        (message) =>
          message.content.includes('Autonomy mode: draft') &&
          message.content.includes('Granted external tool IDs: web-search') &&
          message.content.includes('cannot execute external tools or MCP calls')
      )
    ).toBe(true);
    expect(executions[1]).toMatchObject({
      connection: { id: child.connectionId },
      model: child.model,
      run: {
        parentRunId: run.id,
        rootRunId: run.id,
        depth: 1
      }
    });
    expect(executions[1].messages).toContainEqual({
      role: 'system',
      content: '## Assigned Skills\n### research\nresearch instructions'
    });
    expect(
      executions[1].messages.some((message) => message.content.includes('Child-specific memory.'))
    ).toBe(true);
    expect(executions[1].messages.at(-1)?.content).toContain(
      'Ask a report for evidence and summarize it.'
    );
    expect(executions[2].messages.at(-1)?.content).toContain('Primary-source finding');
    expect(conversations.get(conversation().id)?.messages.at(-1)?.content).toBe(
      'Synthesized answer'
    );
    expect([...conversations.values()].find((item) => item.agentId === child.id)?.threadType).toBe(
      'delegated'
    );
    expect(
      events
        .filter((event) => event.type === 'delegation')
        .map((event) => ({ direction: event.direction, agentPath: event.agentPath }))
    ).toEqual([
      { direction: 'outbound', agentPath: [parent.id, child.id] },
      { direction: 'inbound', agentPath: [parent.id, child.id] }
    ]);
  });

  it('prioritizes a matching specialist over a matching team lead', async () => {
    const parent = {
      ...agent(),
      id: 'jennifer',
      name: 'Jennifer',
      role: 'orchestrator' as const,
      autonomy: 'autonomous' as const
    };
    const child = {
      ...agent(),
      id: 'bob',
      name: 'Bob',
      title: 'Azure SRE specialist',
      reportsTo: parent.id,
      soul: 'Own Azure operations and reliability.'
    };
    const lead = {
      ...agent(),
      id: 'eric',
      name: 'Eric',
      title: 'Azure platform team lead',
      role: 'team-lead' as const,
      reportsTo: parent.id,
      soul: 'Own Azure endpoint architecture and platform decisions.'
    };
    const agents = [parent, lead, child];
    const conversations = new Map([[conversation().id, conversation()]]);
    const executions: RunExecution[] = [];
    const events: RunEvent[] = [];
    const service = new RunService({
      getConversation: async (id) => conversations.get(id),
      saveConversation: async (value) => conversations.set(value.id, structuredClone(value)),
      getAgent: async (id) => agents.find((candidate) => candidate.id === id),
      listAgents: async () => agents,
      getConnection: async () => connection(),
      getDefaultTarget: async () => ({ connectionId: null, model: null }),
      getMemory: async () => ({ teamMemory: '', agentMemory: '' }),
      getSkills: async () => [],
      execute: async (execution) => {
        executions.push(execution);
        if (execution.run.agentId === child.id) {
          execution.onChunk('Bob explains the Azure endpoint.');
        } else if (execution.run.agentId === lead.id) {
          execution.onChunk('Eric incorrectly handled specialist work.');
        } else if (execution.messages.at(-1)?.content.includes('## Delegation results')) {
          execution.onChunk("Jennifer synthesis of Bob's answer.");
        } else {
          execution.onChunk('Jennifer incorrectly performed the Azure work herself.');
        }
      },
      onEvent: (event) => events.push(event)
    });

    const run = await service.start({
      conversationId: conversation().id,
      agentId: parent.id,
      userContent: 'What is an Azure endpoint?',
      idempotencyKey: 'automatic-routing'
    });

    await vi.waitFor(() =>
      expect(
        events.some((event) => event.run.id === run.id && event.run.status === 'completed')
      ).toBe(true)
    );
    expect(executions.map((execution) => execution.run.agentId)).toEqual([child.id, parent.id]);
    expect(executions[1].messages.at(-1)?.content).toContain('Bob explains the Azure endpoint.');
    expect(conversations.get(conversation().id)?.messages.at(-1)?.content).toBe(
      "Jennifer synthesis of Bob's answer."
    );
    expect(executions.some((execution) => execution.run.agentId === lead.id)).toBe(false);
  });

  it('automatically routes down the hierarchy and synthesizes results back up', async () => {
    const root = {
      ...agent(),
      id: 'jennifer',
      name: 'Jennifer',
      role: 'orchestrator' as const,
      autonomy: 'autonomous' as const
    };
    const lead = {
      ...agent(),
      id: 'lta',
      name: 'LTA',
      title: 'Customer Success Account Manager for LTA',
      role: 'team-lead' as const,
      reportsTo: root.id,
      soul: 'Coordinate delivery and synthesize delegated work.'
    };
    const specialist = {
      ...agent(),
      id: 'samuel',
      name: 'IM-Samuel-LTA',
      title: 'Azure SRE specialist',
      reportsTo: lead.id,
      soul: 'Own Azure endpoint configuration, reliability, and incident response.'
    };
    const agents = [root, lead, specialist];
    const conversations = new Map([[conversation().id, conversation()]]);
    const executions: RunExecution[] = [];
    const events: RunEvent[] = [];
    const service = new RunService({
      getConversation: async (id) => conversations.get(id),
      saveConversation: async (value) => conversations.set(value.id, structuredClone(value)),
      getAgent: async (id) => agents.find((candidate) => candidate.id === id),
      listAgents: async () => agents,
      getConnection: async () => connection(),
      getDefaultTarget: async () => ({ connectionId: null, model: null }),
      getMemory: async () => ({ teamMemory: '', agentMemory: '' }),
      getSkills: async () => [],
      execute: async (execution) => {
        executions.push(execution);
        if (execution.run.agentId === specialist.id) {
          execution.onChunk('Azure specialist assessment');
        } else if (execution.run.agentId === lead.id) {
          execution.onChunk('Team lead synthesis');
        } else {
          execution.onChunk('Jennifer executive synthesis');
        }
      },
      onEvent: (event) => events.push(event)
    });

    const run = await service.start({
      conversationId: conversation().id,
      agentId: root.id,
      userContent: 'Assess the Azure endpoint configuration and reliability risks.',
      idempotencyKey: 'nested-automatic-routing'
    });

    await vi.waitFor(() =>
      expect(
        events.some((event) => event.run.id === run.id && event.run.status === 'completed')
      ).toBe(true)
    );
    expect(executions.map((execution) => execution.run.agentId)).toEqual([
      specialist.id,
      lead.id,
      root.id
    ]);
    expect(conversations.get(conversation().id)?.messages.at(-1)?.content).toBe(
      'Jennifer executive synthesis'
    );
  });

  it('falls back to a matching team lead when no specialist matches', async () => {
    const root = {
      ...agent(),
      id: 'jennifer',
      name: 'Jennifer',
      role: 'orchestrator' as const
    };
    const lead = {
      ...agent(),
      id: 'lta',
      name: 'LTA',
      title: 'Customer Success team lead',
      role: 'team-lead' as const,
      reportsTo: root.id,
      soul: 'Own LTA customer adoption, account planning, and success reviews.'
    };
    const specialist = {
      ...agent(),
      id: 'dba',
      name: 'DBA',
      title: 'Database specialist',
      reportsTo: lead.id,
      soul: 'Own SQL tuning and database performance.'
    };
    const agents = [root, lead, specialist];
    const conversations = new Map([[conversation().id, conversation()]]);
    const executions: RunExecution[] = [];
    const events: RunEvent[] = [];
    const service = new RunService({
      getConversation: async (id) => conversations.get(id),
      saveConversation: async (value) => conversations.set(value.id, structuredClone(value)),
      getAgent: async (id) => agents.find((candidate) => candidate.id === id),
      listAgents: async () => agents,
      getConnection: async () => connection(),
      getDefaultTarget: async () => ({ connectionId: null, model: null }),
      getMemory: async () => ({ teamMemory: '', agentMemory: '' }),
      getSkills: async () => [],
      execute: async (execution) => {
        executions.push(execution);
        execution.onChunk(
          execution.run.agentId === lead.id ? 'LTA account plan' : 'Jennifer synthesis'
        );
      },
      onEvent: (event) => events.push(event)
    });

    const run = await service.start({
      conversationId: conversation().id,
      agentId: root.id,
      userContent: 'Prepare the LTA customer adoption and account plan.',
      idempotencyKey: 'team-lead-fallback'
    });

    await vi.waitFor(() =>
      expect(
        events.some((event) => event.run.id === run.id && event.run.status === 'completed')
      ).toBe(true)
    );
    expect(executions.map((execution) => execution.run.agentId)).toEqual([lead.id, root.id]);
  });

  it('keeps unmatched requests with the orchestrator', async () => {
    const parent = {
      ...agent(),
      id: 'jennifer',
      name: 'Jennifer',
      role: 'orchestrator' as const
    };
    const child = {
      ...agent(),
      id: 'lta',
      name: 'LTA',
      title: 'Customer Success Account Manager',
      reportsTo: parent.id,
      soul: 'Own customer success and account planning.'
    };
    const conversations = new Map([[conversation().id, conversation()]]);
    const executions: RunExecution[] = [];
    const events: RunEvent[] = [];
    const service = new RunService({
      getConversation: async (id) => conversations.get(id),
      saveConversation: async (value) => conversations.set(value.id, structuredClone(value)),
      getAgent: async (id) => [parent, child].find((candidate) => candidate.id === id),
      listAgents: async () => [parent, child],
      getConnection: async () => connection(),
      getDefaultTarget: async () => ({ connectionId: null, model: null }),
      getMemory: async () => ({ teamMemory: '', agentMemory: '' }),
      getSkills: async () => [],
      execute: async (execution) => {
        executions.push(execution);
        execution.onChunk('Hello from Jennifer.');
      },
      onEvent: (event) => events.push(event)
    });

    const run = await service.start({
      conversationId: conversation().id,
      agentId: parent.id,
      userContent: 'Hello, how are you?',
      idempotencyKey: 'unmatched-routing'
    });

    await vi.waitFor(() =>
      expect(
        events.some((event) => event.run.id === run.id && event.run.status === 'completed')
      ).toBe(true)
    );
    expect(executions.map((execution) => execution.run.agentId)).toEqual([parent.id]);
  });

  it('automatically fans out to explicitly named direct reports', async () => {
    const parent = {
      ...agent(),
      id: 'jennifer',
      name: 'Jennifer',
      role: 'orchestrator' as const
    };
    const lta = { ...agent(), id: 'lta', name: 'LTA', reportsTo: parent.id };
    const bob = { ...agent(), id: 'bob', name: 'Bob', reportsTo: parent.id };
    const agents = [parent, lta, bob];
    const conversations = new Map([[conversation().id, conversation()]]);
    const executions: RunExecution[] = [];
    const events: RunEvent[] = [];
    const service = new RunService({
      getConversation: async (id) => conversations.get(id),
      saveConversation: async (value) => conversations.set(value.id, structuredClone(value)),
      getAgent: async (id) => agents.find((candidate) => candidate.id === id),
      listAgents: async () => agents,
      getConnection: async () => connection(),
      getDefaultTarget: async () => ({ connectionId: null, model: null }),
      getMemory: async () => ({ teamMemory: '', agentMemory: '' }),
      getSkills: async () => [],
      execute: async (execution) => {
        executions.push(execution);
        execution.onChunk(
          execution.run.agentId === parent.id
            ? 'Jennifer synthesis'
            : `${execution.run.agentId} assessment`
        );
      },
      onEvent: (event) => events.push(event)
    });

    const run = await service.start({
      conversationId: conversation().id,
      agentId: parent.id,
      userContent: 'LTA and Bob, assess the customer and technical risks for this plan.',
      idempotencyKey: 'named-fan-out'
    });

    await vi.waitFor(() =>
      expect(
        events.some((event) => event.run.id === run.id && event.run.status === 'completed')
      ).toBe(true)
    );
    expect(new Set(executions.slice(0, 2).map((execution) => execution.run.agentId))).toEqual(
      new Set([lta.id, bob.id])
    );
    expect(executions.at(-1)?.run.agentId).toBe(parent.id);
    expect(executions.filter((execution) => execution.run.agentId === parent.id)).toHaveLength(1);
  });

  it('rejects delegation to an agent that is not an active direct report', async () => {
    const parent = {
      ...agent(),
      id: 'orchestrator',
      role: 'orchestrator' as const,
      autonomy: 'autonomous' as const
    };
    const unrelated = { ...agent(), id: 'unrelated', reportsTo: 'other-manager' };
    const conversations = new Map([[conversation().id, conversation()]]);
    const events: RunEvent[] = [];
    const execute = vi.fn(async ({ onChunk }: RunExecution) => {
      onChunk(
        '<delegation-request>{"requests":[{"agentId":"unrelated","task":"Do work"}]}</delegation-request>'
      );
    });
    const service = new RunService({
      getConversation: async (id) => conversations.get(id),
      saveConversation: async (value) => conversations.set(value.id, structuredClone(value)),
      getAgent: async (id) => [parent, unrelated].find((candidate) => candidate.id === id),
      listAgents: async () => [parent, unrelated],
      getConnection: async () => connection(),
      getDefaultTarget: async () => ({ connectionId: null, model: null }),
      getMemory: async () => ({ teamMemory: '', agentMemory: '' }),
      getSkills: async () => [],
      execute,
      onEvent: (event) => events.push(event)
    });

    const run = await service.start({
      conversationId: conversation().id,
      agentId: parent.id,
      userContent: 'Delegate this.',
      idempotencyKey: 'invalid-target'
    });

    await vi.waitFor(() =>
      expect(
        events.find((event) => event.run.id === run.id && event.run.status === 'failed')
      ).toBeTruthy()
    );
    expect(execute).toHaveBeenCalledTimes(1);
    expect(events.at(-1)?.run.error).toBe('Delegation target must be an active direct report.');
    expect(conversations.get(conversation().id)?.messages.at(-1)?.content).toContain(
      'Delegation target must be an active direct report.'
    );
  });

  it('rejects delegation fan-out above the concurrency limit before starting children', async () => {
    const parent = {
      ...agent(),
      id: 'orchestrator',
      role: 'orchestrator' as const,
      autonomy: 'autonomous' as const
    };
    const children = Array.from({ length: 4 }, (_, index) => ({
      ...agent(),
      id: `child-${index}`,
      reportsTo: parent.id
    }));
    const agents = [parent, ...children];
    const conversations = new Map([[conversation().id, conversation()]]);
    const events: RunEvent[] = [];
    const execute = vi.fn(async ({ onChunk }: RunExecution) => {
      onChunk(
        `<delegation-request>${JSON.stringify({
          requests: children.map((child) => ({ agentId: child.id, task: 'Bounded work' }))
        })}</delegation-request>`
      );
    });
    const service = new RunService({
      getConversation: async (id) => conversations.get(id),
      saveConversation: async (value) => conversations.set(value.id, structuredClone(value)),
      getAgent: async (id) => agents.find((candidate) => candidate.id === id),
      listAgents: async () => agents,
      getConnection: async () => connection(),
      getDefaultTarget: async () => ({ connectionId: null, model: null }),
      getMemory: async () => ({ teamMemory: '', agentMemory: '' }),
      getSkills: async () => [],
      execute,
      onEvent: (event) => events.push(event)
    });

    const run = await service.start({
      conversationId: conversation().id,
      agentId: parent.id,
      userContent: 'Attempt excessive fan-out.',
      idempotencyKey: 'fan-out-limit'
    });

    await vi.waitFor(() =>
      expect(
        events.find((event) => event.run.id === run.id && event.run.status === 'failed')
      ).toBeTruthy()
    );
    expect(execute).toHaveBeenCalledTimes(1);
    expect(events.at(-1)?.run.error).toBe('Delegation requires 1-3 requests.');
  });

  it('stops delegation beyond the configured depth and returns the failure for synthesis', async () => {
    const root = {
      ...agent(),
      id: 'root',
      name: 'Root',
      role: 'orchestrator' as const,
      autonomy: 'autonomous' as const
    };
    const lead = {
      ...agent(),
      id: 'lead',
      name: 'Lead',
      role: 'team-lead' as const,
      reportsTo: root.id,
      autonomy: 'autonomous' as const
    };
    const nested = {
      ...lead,
      id: 'nested',
      name: 'Nested lead',
      reportsTo: lead.id
    };
    const tooDeep = { ...agent(), id: 'too-deep', reportsTo: nested.id };
    const agents = [root, lead, nested, tooDeep];
    const conversations = new Map([[conversation().id, conversation()]]);
    const events: RunEvent[] = [];
    const calls = new Map<string, number>();
    const executions: RunExecution[] = [];
    const service = new RunService({
      getConversation: async (id) => conversations.get(id),
      saveConversation: async (value) => conversations.set(value.id, structuredClone(value)),
      getAgent: async (id) => agents.find((candidate) => candidate.id === id),
      listAgents: async () => agents,
      getConnection: async () => connection(),
      getDefaultTarget: async () => ({ connectionId: null, model: null }),
      getMemory: async () => ({ teamMemory: '', agentMemory: '' }),
      getSkills: async () => [],
      execute: async (execution) => {
        executions.push(execution);
        const id = execution.run.agentId!;
        const count = (calls.get(id) ?? 0) + 1;
        calls.set(id, count);
        if (id === root.id && count === 1) {
          execution.onChunk(
            '<delegation-request>{"requests":[{"agentId":"lead","task":"Lead this"}]}</delegation-request>'
          );
        } else if (id === lead.id && count === 1) {
          execution.onChunk(
            '<delegation-request>{"requests":[{"agentId":"nested","task":"Go deeper"}]}</delegation-request>'
          );
        } else if (id === nested.id) {
          execution.onChunk(
            '<delegation-request>{"requests":[{"agentId":"too-deep","task":"Too deep"}]}</delegation-request>'
          );
        } else {
          execution.onChunk(`${id} synthesis`);
        }
      },
      onEvent: (event) => events.push(event)
    });

    const run = await service.start({
      conversationId: conversation().id,
      agentId: root.id,
      userContent: 'Test bounded delegation.',
      idempotencyKey: 'depth-limit'
    });

    await vi.waitFor(() =>
      expect(
        events.find((event) => event.run.id === run.id && event.run.status === 'completed')
      ).toBeTruthy()
    );
    expect(executions.some((execution) => execution.run.agentId === tooDeep.id)).toBe(false);
    expect(
      events.find((event) => event.run.agentId === nested.id && event.run.status === 'failed')?.run
        .error
    ).toBe('Delegation depth cannot exceed 2.');
    expect(
      [...executions]
        .reverse()
        .find((execution) => execution.run.agentId === lead.id)
        ?.messages.at(-1)?.content
    ).toContain('Delegation depth cannot exceed 2.');
  });

  it('detects a delegation loop even if corrupted hierarchy data contains a cycle', async () => {
    const root = {
      ...agent(),
      id: 'root',
      name: 'Root',
      role: 'orchestrator' as const,
      reportsTo: 'lead',
      autonomy: 'autonomous' as const
    };
    const lead = {
      ...agent(),
      id: 'lead',
      name: 'Lead',
      role: 'team-lead' as const,
      reportsTo: root.id,
      autonomy: 'autonomous' as const
    };
    const agents = [root, lead];
    const conversations = new Map([[conversation().id, conversation()]]);
    const events: RunEvent[] = [];
    const calls = new Map<string, number>();
    const executions: RunExecution[] = [];
    const service = new RunService({
      getConversation: async (id) => conversations.get(id),
      saveConversation: async (value) => conversations.set(value.id, structuredClone(value)),
      getAgent: async (id) => agents.find((candidate) => candidate.id === id),
      listAgents: async () => agents,
      getConnection: async () => connection(),
      getDefaultTarget: async () => ({ connectionId: null, model: null }),
      getMemory: async () => ({ teamMemory: '', agentMemory: '' }),
      getSkills: async () => [],
      execute: async (execution) => {
        executions.push(execution);
        const id = execution.run.agentId!;
        const count = (calls.get(id) ?? 0) + 1;
        calls.set(id, count);
        if (id === root.id && count === 1) {
          execution.onChunk(
            '<delegation-request>{"requests":[{"agentId":"lead","task":"Lead this"}]}</delegation-request>'
          );
        } else if (id === lead.id) {
          execution.onChunk(
            '<delegation-request>{"requests":[{"agentId":"root","task":"Loop back"}]}</delegation-request>'
          );
        } else {
          execution.onChunk('Root synthesis');
        }
      },
      onEvent: (event) => events.push(event)
    });

    const run = await service.start({
      conversationId: conversation().id,
      agentId: root.id,
      userContent: 'Test loop protection.',
      idempotencyKey: 'loop-limit'
    });

    await vi.waitFor(() =>
      expect(
        events.find((event) => event.run.id === run.id && event.run.status === 'completed')
      ).toBeTruthy()
    );
    expect(executions.map((execution) => execution.run.agentId)).toEqual([
      root.id,
      lead.id,
      root.id
    ]);
    expect(
      events.find((event) => event.run.agentId === lead.id && event.run.status === 'failed')?.run
        .error
    ).toBe('Delegation loop detected.');
  });

  it('passes a child provider failure to the parent synthesis without failing the parent run', async () => {
    const parent = {
      ...agent(),
      id: 'orchestrator',
      role: 'orchestrator' as const,
      autonomy: 'autonomous' as const
    };
    const child = { ...agent(), id: 'child', reportsTo: parent.id };
    const agents = [parent, child];
    const conversations = new Map([[conversation().id, conversation()]]);
    const events: RunEvent[] = [];
    let parentCalls = 0;
    let synthesisMessages: ChatMessage[] = [];
    const service = new RunService({
      getConversation: async (id) => conversations.get(id),
      saveConversation: async (value) => conversations.set(value.id, structuredClone(value)),
      getAgent: async (id) => agents.find((candidate) => candidate.id === id),
      listAgents: async () => agents,
      getConnection: async () => connection(),
      getDefaultTarget: async () => ({ connectionId: null, model: null }),
      getMemory: async () => ({ teamMemory: '', agentMemory: '' }),
      getSkills: async () => [],
      execute: async (execution) => {
        if (execution.run.agentId === child.id) throw new Error('Child provider unavailable.');
        parentCalls += 1;
        if (parentCalls === 1) {
          execution.onChunk(
            '<delegation-request>{"requests":[{"agentId":"child","task":"Investigate"}]}</delegation-request>'
          );
        } else {
          synthesisMessages = execution.messages;
          execution.onChunk('Final answer with disclosed limitation.');
        }
      },
      onEvent: (event) => events.push(event)
    });

    const run = await service.start({
      conversationId: conversation().id,
      agentId: parent.id,
      userContent: 'Delegate despite a provider outage.',
      idempotencyKey: 'child-failure'
    });

    await vi.waitFor(() =>
      expect(
        events.find((event) => event.run.id === run.id && event.run.status === 'completed')
      ).toBeTruthy()
    );
    expect(
      events.find((event) => event.run.agentId === child.id && event.run.status === 'failed')?.run
        .error
    ).toBe('Child provider unavailable.');
    expect(synthesisMessages.at(-1)?.content).toContain('Child provider unavailable.');
    expect(synthesisMessages.at(-1)?.content).toContain('"status":"failed"');
    expect(conversations.get(conversation().id)?.messages.at(-1)?.content).toBe(
      'Final answer with disclosed limitation.'
    );
  });

  it('rejects a second delegation envelope during synthesis', async () => {
    const parent = {
      ...agent(),
      id: 'orchestrator',
      role: 'orchestrator' as const,
      autonomy: 'autonomous' as const
    };
    const child = { ...agent(), id: 'child', reportsTo: parent.id };
    const agents = [parent, child];
    const conversations = new Map([[conversation().id, conversation()]]);
    const events: RunEvent[] = [];
    const executions: RunExecution[] = [];
    let parentCalls = 0;
    const envelope =
      '<delegation-request>{"requests":[{"agentId":"child","task":"Try again"}]}</delegation-request>';
    const service = new RunService({
      getConversation: async (id) => conversations.get(id),
      saveConversation: async (value) => conversations.set(value.id, structuredClone(value)),
      getAgent: async (id) => agents.find((candidate) => candidate.id === id),
      listAgents: async () => agents,
      getConnection: async () => connection(),
      getDefaultTarget: async () => ({ connectionId: null, model: null }),
      getMemory: async () => ({ teamMemory: '', agentMemory: '' }),
      getSkills: async () => [],
      execute: async (execution) => {
        executions.push(execution);
        if (execution.run.agentId === child.id) {
          execution.onChunk('Child result');
          return;
        }
        parentCalls += 1;
        execution.onChunk(envelope);
      },
      onEvent: (event) => events.push(event)
    });

    const run = await service.start({
      conversationId: conversation().id,
      agentId: parent.id,
      userContent: 'Do not recurse forever.',
      idempotencyKey: 'one-round-only'
    });

    await vi.waitFor(() =>
      expect(
        events.find((event) => event.run.id === run.id && event.run.status === 'failed')
      ).toBeTruthy()
    );
    expect(parentCalls).toBe(2);
    expect(executions.map((execution) => execution.run.agentId)).toEqual([
      parent.id,
      child.id,
      parent.id
    ]);
    expect(events.at(-1)?.run.error).toBe('Only one delegation round is allowed per run.');
    expect(JSON.stringify(conversations.get(conversation().id))).not.toContain(envelope);
  });

  it('cancels delegated children with the parent without persisting the control envelope', async () => {
    const parent = {
      ...agent(),
      id: 'orchestrator',
      role: 'orchestrator' as const,
      autonomy: 'autonomous' as const
    };
    const child = { ...agent(), id: 'child', reportsTo: parent.id };
    const agents = [parent, child];
    const conversations = new Map([[conversation().id, conversation()]]);
    const events: RunEvent[] = [];
    const service = new RunService({
      getConversation: async (id) => conversations.get(id),
      saveConversation: async (value) => conversations.set(value.id, structuredClone(value)),
      getAgent: async (id) => agents.find((candidate) => candidate.id === id),
      listAgents: async () => agents,
      getConnection: async () => connection(),
      getDefaultTarget: async () => ({ connectionId: null, model: null }),
      getMemory: async () => ({ teamMemory: '', agentMemory: '' }),
      getSkills: async () => [],
      execute: async (execution) => {
        if (execution.run.agentId === parent.id) {
          execution.onChunk(
            '<delegation-request>{"requests":[{"agentId":"child","task":"Wait"}]}</delegation-request>'
          );
          return;
        }
        await new Promise<void>((_resolve, reject) => {
          execution.signal.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError'))
          );
        });
      },
      onEvent: (event) => events.push(event)
    });

    const run = await service.start({
      conversationId: conversation().id,
      agentId: parent.id,
      userContent: 'Delegate cancellable work.',
      idempotencyKey: 'cancel-delegation'
    });
    await vi.waitFor(() =>
      expect(
        events.some((event) => event.run.agentId === child.id && event.run.status === 'running')
      ).toBe(true)
    );
    expect(service.cancel(run.id)).toBe(true);

    await vi.waitFor(() =>
      expect(
        events.find((event) => event.run.id === run.id && event.run.status === 'cancelled')
      ).toBeTruthy()
    );
    expect(
      events.find((event) => event.run.agentId === child.id && event.run.status === 'cancelled')
    ).toBeTruthy();
    expect(conversations.get(conversation().id)?.messages.at(-1)?.content).toContain(
      'Generation stopped.'
    );
    expect(JSON.stringify(conversations.get(conversation().id))).not.toContain(
      '<delegation-request>'
    );
  });

  it('does not leave a child running when cancellation races with child setup', async () => {
    const parent = {
      ...agent(),
      id: 'orchestrator',
      role: 'orchestrator' as const,
      autonomy: 'autonomous' as const
    };
    const child = { ...agent(), id: 'child', reportsTo: parent.id };
    const agents = [parent, child];
    const conversations = new Map([[conversation().id, conversation()]]);
    const events: RunEvent[] = [];
    let releaseChildLookup!: () => void;
    const childLookup = new Promise<void>((resolve) => {
      releaseChildLookup = resolve;
    });
    const service = new RunService({
      getConversation: async (id) => conversations.get(id),
      saveConversation: async (value) => conversations.set(value.id, structuredClone(value)),
      getAgent: async (id) => {
        if (id === child.id) await childLookup;
        return agents.find((candidate) => candidate.id === id);
      },
      listAgents: async () => agents,
      getConnection: async () => connection(),
      getDefaultTarget: async () => ({ connectionId: null, model: null }),
      getMemory: async () => ({ teamMemory: '', agentMemory: '' }),
      getSkills: async () => [],
      execute: async (execution) => {
        if (execution.run.agentId === parent.id) {
          execution.onChunk(
            '<delegation-request>{"requests":[{"agentId":"child","task":"Wait"}]}</delegation-request>'
          );
        }
      },
      onEvent: (event) => events.push(event)
    });

    const run = await service.start({
      conversationId: conversation().id,
      agentId: parent.id,
      userContent: 'Cancel during setup.',
      idempotencyKey: 'cancel-setup-race'
    });
    await vi.waitFor(() =>
      expect(service.listActive().some((item) => item.id === run.id)).toBe(true)
    );
    expect(service.cancel(run.id)).toBe(true);
    releaseChildLookup();

    await vi.waitFor(() =>
      expect(
        events.find((event) => event.run.id === run.id && event.run.status === 'cancelled')
      ).toBeTruthy()
    );
    expect(service.listActive()).toEqual([]);
    const childStates = events
      .filter((event) => event.run.agentId === child.id && event.type === 'state')
      .map((event) => event.run.status);
    expect(
      childStates.length === 0 || ['completed', 'failed', 'cancelled'].includes(childStates.at(-1)!)
    ).toBe(true);
  });

  it.each([100, 250, 1_000])(
    'keeps routing instructions bounded for a %,i-agent hierarchy',
    async (agentCount) => {
      const root = {
        ...agent(),
        id: 'root',
        name: 'Root',
        title: 'Orchestrator',
        role: 'orchestrator' as const,
        reportsTo: null,
        capabilities: 'Coordinate work across domain leads.'
      };
      const leads = Array.from({ length: 10 }, (_, index) => ({
        ...agent(),
        id: `lead-${index}`,
        name: `Lead ${index}`,
        title: `Domain ${index} lead`,
        role: 'team-lead' as const,
        reportsTo: root.id,
        soul: '',
        capabilities: `domain-${index} coordination`
      }));
      const specialists = Array.from({ length: agentCount - 11 }, (_, index) => ({
        ...agent(),
        id: `specialist-${index}`,
        name: `Specialist ${index}`,
        title: `Capability ${index} specialist`,
        reportsTo: leads[index % leads.length].id,
        soul: '',
        capabilities: `capability-${index} focused work`
      }));
      const agents = [root, ...leads, ...specialists];
      const conversations = new Map([[conversation().id, conversation()]]);
      let routingContext = '';
      const events: RunEvent[] = [];
      const service = new RunService({
        getConversation: async (id) => conversations.get(id),
        saveConversation: async (value) => conversations.set(value.id, structuredClone(value)),
        getAgent: async (id) => agents.find((candidate) => candidate.id === id),
        listAgents: async () => agents,
        getConnection: async () => connection(),
        getDefaultTarget: async () => ({ connectionId: null, model: null }),
        getMemory: async () => ({ teamMemory: '', agentMemory: '' }),
        getSkills: async () => [],
        execute: async (execution) => {
          routingContext =
            execution.messages.find((message) =>
              message.content.includes('## Internal delegation transport')
            )?.content ?? '';
          execution.onChunk('Hello from the orchestrator.');
        },
        onEvent: (event) => events.push(event)
      });

      const run = await service.start({
        conversationId: conversation().id,
        agentId: root.id,
        userContent: 'Say hello to this team.',
        idempotencyKey: `scale-${agentCount}`
      });
      await vi.waitFor(() =>
        expect(
          events.some((event) => event.run.id === run.id && event.run.status === 'completed')
        ).toBe(true)
      );

      expect(routingContext.length).toBeLessThanOrEqual(8_500);
      expect(routingContext.match(/"agentId":/g)?.length).toBeLessThanOrEqual(6);
      expect(routingContext).not.toContain(`specialist-${agentCount - 12}`);
    }
  );

  it('serializes provider work for the same agent through admission control', async () => {
    const conversations = new Map(
      ['conversation-1', 'conversation-2'].map((id) => [id, { ...conversation(), id }])
    );
    const releases: Array<() => void> = [];
    let concurrent = 0;
    let peak = 0;
    const events: RunEvent[] = [];
    const execute = vi.fn(async (execution: RunExecution) => {
      concurrent += 1;
      peak = Math.max(peak, concurrent);
      await new Promise<void>((resolve) => releases.push(resolve));
      concurrent -= 1;
      execution.onChunk('Done');
    });
    const service = new RunService({
      getConversation: async (id) => conversations.get(id),
      saveConversation: async (value) => conversations.set(value.id, structuredClone(value)),
      getAgent: async () => agent(),
      listAgents: async () => [agent()],
      getConnection: async () => connection(),
      getDefaultTarget: async () => ({ connectionId: null, model: null }),
      getMemory: async () => ({ teamMemory: '', agentMemory: '' }),
      getSkills: async () => [],
      execute,
      onEvent: (event) => events.push(event),
      admissionLimits: { global: 8, provider: 4, team: 3, agent: 1 }
    });

    const first = await service.start({
      conversationId: 'conversation-1',
      agentId: 'agent-1',
      userContent: 'First',
      idempotencyKey: 'admission-1'
    });
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    const second = await service.start({
      conversationId: 'conversation-2',
      agentId: 'agent-1',
      userContent: 'Second',
      idempotencyKey: 'admission-2'
    });
    expect(execute).toHaveBeenCalledTimes(1);

    releases.shift()?.();
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
    releases.shift()?.();
    await vi.waitFor(() =>
      expect(
        events.filter(
          (event) =>
            [first.id, second.id].includes(event.run.id) && event.run.status === 'completed'
        )
      ).toHaveLength(2)
    );
    expect(peak).toBe(1);
  });

  describe('MCP tool transport', () => {
    function mcpAgent(): AgentConfig {
      return { ...agent(), tools: ['mcp'] };
    }

    function mcpDeps(overrides: Record<string, unknown>) {
      return {
        getConversation: async () => conversation(),
        saveConversation: async () => undefined,
        getAgent: async () => mcpAgent(),
        listAgents: async () => [mcpAgent()],
        getConnection: async () => connection(),
        getDefaultTarget: async () => ({ connectionId: null, model: null }),
        getMemory: async () => ({ teamMemory: '', agentMemory: '' }),
        getSkills: async () => [],
        onEvent: () => undefined,
        ...overrides
      };
    }

    it('advertises the tool catalog only to agents granted the mcp tool', async () => {
      const listMcpTools = vi.fn(async () => ({
        tools: [
          {
            serverId: 'server-1',
            serverLabel: 'Microsoft Work IQ',
            name: 'fetch',
            description: 'Read Microsoft 365 resources by path.'
          }
        ],
        errors: []
      }));
      let execution: RunExecution | undefined;
      const service = new RunService(
        mcpDeps({
          getAgent: async () => agent(),
          listAgents: async () => [agent()],
          listMcpTools,
          callMcpTool: async () => ({ ok: true, content: '' }),
          execute: async (value: RunExecution) => {
            execution = value;
            value.onChunk('done');
          }
        }) as never
      );

      await service.start({
        conversationId: 'conversation-1',
        agentId: 'agent-1',
        userContent: 'Any mail from Sarah?',
        idempotencyKey: 'mcp-off'
      });

      await vi.waitFor(() => expect(execution).toBeDefined());
      expect(listMcpTools).not.toHaveBeenCalled();
      expect(execution!.messages.some((m) => m.content.includes('MCP tool transport'))).toBe(false);
    });

    it('gives a Projects-only agent consistent project declaration instructions', async () => {
      const projectsAgent = { ...agent(), tools: ['projects'] };
      const listMcpTools = vi.fn(async () => ({
        tools: [
          {
            serverId: 'projects',
            serverLabel: 'Projects (built-in)',
            name: 'projects.create',
            description: 'Create a project board.'
          }
        ],
        errors: []
      }));
      let execution: RunExecution | undefined;
      const service = new RunService(
        mcpDeps({
          getAgent: async () => projectsAgent,
          listAgents: async () => [projectsAgent],
          listMcpTools,
          callMcpTool: async () => ({ ok: true, content: '' }),
          execute: async (value: RunExecution) => {
            execution = value;
            value.onChunk('done');
          }
        }) as never
      );

      await service.start({
        conversationId: 'conversation-1',
        agentId: 'agent-1',
        userContent: 'Build and launch a customer portal over the next month.',
        idempotencyKey: 'projects-only'
      });

      await vi.waitFor(() => expect(execution).toBeDefined());
      const instructions = execution!.messages.map((message) => message.content).join('\n');
      expect(listMcpTools).toHaveBeenCalledOnce();
      expect(instructions).toContain('## Project tracking');
      expect(instructions).toContain('durable outcome');
      expect(instructions).toContain('projects.list');
      expect(instructions).toContain('projects.create');
      expect(instructions).not.toContain('It cannot execute external tools or MCP calls');
    });

    it('executes a tool round and feeds the result back to the model', async () => {
      const listMcpTools = async () => ({
        tools: [{ serverId: 'server-1', serverLabel: 'Microsoft Work IQ', name: 'fetch' }],
        errors: []
      });
      const callMcpTool = vi.fn(async () => ({ ok: true, content: 'Subject: Budget review' }));
      const executions: RunExecution[] = [];
      const service = new RunService(
        mcpDeps({
          listMcpTools,
          callMcpTool,
          execute: async (value: RunExecution) => {
            executions.push(value);
            value.onChunk(
              executions.length === 1
                ? '<mcp-call>{"calls":[{"serverId":"server-1","tool":"fetch","arguments":{"path":"/me/messages"}}]}</mcp-call>'
                : 'Sarah wrote about the budget review.'
            );
          }
        }) as never
      );

      const view = await service.start({
        conversationId: 'conversation-1',
        agentId: 'agent-1',
        userContent: 'Any mail from Sarah?',
        idempotencyKey: 'mcp-round'
      });

      await vi.waitFor(() => expect(executions).toHaveLength(2));
      // The call also carries an AbortSignal and an onPending callback so a run can be
      // cancelled mid-tool, so match the meaningful fields rather than the whole object.
      expect(callMcpTool).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: 'agent-1',
          runId: view.id,
          serverId: 'server-1',
          tool: 'fetch',
          arguments: { path: '/me/messages' }
        })
      );
      expect(executions[0].messages.some((m) => m.content.includes('MCP tool transport'))).toBe(
        true
      );
      const followUp = executions[1].messages.at(-1)!.content;
      expect(followUp).toContain('MCP tool results');
      expect(followUp).toContain('Subject: Budget review');
    });

    it('lets a tool-enabled orchestrator inspect MCP data before delegating', async () => {
      const root = {
        ...mcpAgent(),
        id: 'jennifer',
        name: 'Jennifer',
        role: 'orchestrator' as const,
        autonomy: 'autonomous' as const
      };
      const child = {
        ...agent(),
        id: 'project-agent',
        name: 'Project Agent',
        title: 'Project operations specialist',
        reportsTo: root.id,
        soul: 'Own project management and meeting follow-up.'
      };
      const agents = [root, child];
      const conversations = new Map([[conversation().id, conversation()]]);
      const executions: RunExecution[] = [];
      const service = new RunService(
        mcpDeps({
          getConversation: async (id: string) => conversations.get(id),
          saveConversation: async (value: Conversation) =>
            conversations.set(value.id, structuredClone(value)),
          getAgent: async (id: string) => agents.find((candidate) => candidate.id === id),
          listAgents: async () => agents,
          listMcpTools: async () => ({
            tools: [{ serverId: 'work-iq', serverLabel: 'Microsoft Work IQ', name: 'fetch' }],
            errors: []
          }),
          callMcpTool: async () => ({ ok: true, content: 'New project review at 10:00.' }),
          execute: async (value: RunExecution) => {
            executions.push(value);
            const prompt = value.messages.at(-1)?.content ?? '';
            if (value.run.agentId === child.id) {
              value.onChunk('Project Agent prepared the follow-up.');
            } else if (prompt.includes('## MCP tool results')) {
              value.onChunk(
                '<delegation-request>{"requests":[{"agentId":"project-agent","task":"Handle the project review follow-up."}]}</delegation-request>'
              );
            } else if (prompt.includes('## Delegation results')) {
              value.onChunk('Jennifer completed the heartbeat.');
            } else {
              value.onChunk(
                '<mcp-call>{"calls":[{"serverId":"work-iq","tool":"fetch","arguments":{}}]}</mcp-call>'
              );
            }
          }
        }) as never
      );

      await service.start({
        conversationId: conversation().id,
        agentId: root.id,
        userContent:
          'Check meeting and project management updates, then pass follow-up to the project agent.',
        idempotencyKey: 'mcp-before-delegation'
      });

      await vi.waitFor(() => expect(executions).toHaveLength(4));
      expect(executions.map((execution) => execution.run.agentId)).toEqual([
        root.id,
        root.id,
        child.id,
        root.id
      ]);
      expect(conversations.get(conversation().id)?.messages.at(-1)?.content).toBe(
        'Jennifer completed the heartbeat.'
      );
    });

    it('hides mutating tools from a read-only run', async () => {
      const executions: RunExecution[] = [];
      const callMcpTool = vi.fn(async () => ({ ok: true, content: 'sent' }));
      const service = new RunService(
        mcpDeps({
          listMcpTools: async () => ({
            tools: [
              {
                serverId: 'work-iq',
                serverLabel: 'Microsoft Work IQ',
                name: 'fetch',
                readOnlyHint: true
              },
              {
                serverId: 'work-iq',
                serverLabel: 'Microsoft Work IQ',
                name: 'send_message',
                readOnlyHint: false
              }
            ],
            errors: []
          }),
          callMcpTool,
          execute: async (value: RunExecution) => {
            executions.push(value);
            value.onChunk(
              executions.length === 1
                ? '<mcp-call>{"calls":[{"serverId":"work-iq","tool":"send_message","arguments":{}}]}</mcp-call>'
                : 'No changes made.'
            );
          }
        }) as never
      );

      await service.start({
        conversationId: 'conversation-1',
        agentId: 'agent-1',
        userContent: 'Run the heartbeat without changing anything.',
        idempotencyKey: 'read-only-tools',
        toolMode: 'read-only'
      });

      await vi.waitFor(() => expect(executions).toHaveLength(2));
      const instructions = executions[0].messages.map((message) => message.content).join('\n');
      expect(instructions).toContain('Run tool mode: read-only');
      expect(instructions).toContain('"tool":"fetch"');
      expect(instructions).not.toContain('"tool":"send_message"');
      expect(callMcpTool).not.toHaveBeenCalled();
    });

    it('refuses tools that are not in the run catalog without calling the hub', async () => {
      const callMcpTool = vi.fn(async () => ({ ok: true, content: 'never' }));
      const executions: RunExecution[] = [];
      const service = new RunService(
        mcpDeps({
          listMcpTools: async () => ({
            tools: [{ serverId: 'server-1', serverLabel: 'Work IQ', name: 'fetch' }],
            errors: []
          }),
          callMcpTool,
          execute: async (value: RunExecution) => {
            executions.push(value);
            value.onChunk(
              executions.length === 1
                ? '<mcp-call>{"calls":[{"serverId":"server-1","tool":"delete_entity","arguments":{}}]}</mcp-call>'
                : 'I could not run that tool.'
            );
          }
        }) as never
      );

      await service.start({
        conversationId: 'conversation-1',
        agentId: 'agent-1',
        userContent: 'Delete everything',
        idempotencyKey: 'mcp-catalog'
      });

      await vi.waitFor(() => expect(executions).toHaveLength(2));
      expect(callMcpTool).not.toHaveBeenCalled();
      expect(executions[1].messages.at(-1)!.content).toContain('not in the run tool catalog');
    });

    it('caps the tool rounds and completes with the model prose instead of failing', async () => {
      const executions: RunExecution[] = [];
      const events: RunEvent[] = [];
      const service = new RunService(
        mcpDeps({
          onEvent: (event: RunEvent) => events.push(event),
          listMcpTools: async () => ({
            tools: [{ serverId: 'server-1', serverLabel: 'Work IQ', name: 'fetch' }],
            errors: []
          }),
          callMcpTool: async () => ({ ok: true, content: 'data' }),
          execute: async (value: RunExecution) => {
            executions.push(value);
            value.onChunk(
              'Still checking.<mcp-call>{"calls":[{"serverId":"server-1","tool":"fetch","arguments":{}}]}</mcp-call>'
            );
          }
        }) as never
      );

      await service.start({
        conversationId: 'conversation-1',
        agentId: 'agent-1',
        userContent: 'Loop forever',
        idempotencyKey: 'mcp-loop'
      });

      await vi.waitFor(() =>
        expect(events.some((event) => event.run.status === 'completed')).toBe(true)
      );
      expect(events.some((event) => event.run.status === 'failed')).toBe(false);
      // One initial call plus MAX_MCP_ROUNDS follow-ups, then the loop stops.
      expect(executions).toHaveLength(5);
      expect(events.find((event) => event.type === 'chunk')?.delta).toContain('Still checking.');
    });

    it('runs a tool call that the model wrapped in prose or a code fence', async () => {
      const callMcpTool = vi.fn(async () => ({ ok: true, content: 'Subject: Budget review' }));
      const executions: RunExecution[] = [];
      const service = new RunService(
        mcpDeps({
          listMcpTools: async () => ({
            tools: [{ serverId: 'server-1', serverLabel: 'Work IQ', name: 'fetch' }],
            errors: []
          }),
          callMcpTool,
          execute: async (value: RunExecution) => {
            executions.push(value);
            value.onChunk(
              executions.length === 1
                ? 'Let me check your inbox.\n\n<mcp-call>\n```json\n{"calls":[{"serverId":"server-1","tool":"fetch","arguments":{"entityUrls":["/me/messages"]}}]}\n```\n</mcp-call>'
                : 'Sarah wrote about the budget review.'
            );
          }
        }) as never
      );

      await service.start({
        conversationId: 'conversation-1',
        agentId: 'agent-1',
        userContent: 'Any mail from Sarah?',
        idempotencyKey: 'mcp-prose'
      });

      await vi.waitFor(() => expect(executions).toHaveLength(2));
      expect(callMcpTool).toHaveBeenCalledWith(
        expect.objectContaining({ tool: 'fetch', arguments: { entityUrls: ['/me/messages'] } })
      );
      expect(executions[1].messages.at(-1)!.content).toContain('Subject: Budget review');
    });

    it('asks the model to retry after a malformed envelope instead of failing the run', async () => {
      const callMcpTool = vi.fn(async () => ({ ok: true, content: 'never' }));
      const executions: RunExecution[] = [];
      const events: RunEvent[] = [];
      const service = new RunService(
        mcpDeps({
          onEvent: (event: RunEvent) => events.push(event),
          listMcpTools: async () => ({
            tools: [{ serverId: 'server-1', serverLabel: 'Work IQ', name: 'fetch' }],
            errors: []
          }),
          callMcpTool,
          execute: async (value: RunExecution) => {
            executions.push(value);
            value.onChunk(
              executions.length === 1
                ? '<mcp-call>{ not json at all }</mcp-call>'
                : 'I could not read your mail.'
            );
          }
        }) as never
      );

      await service.start({
        conversationId: 'conversation-1',
        agentId: 'agent-1',
        userContent: 'Any mail?',
        idempotencyKey: 'mcp-malformed'
      });

      await vi.waitFor(() => expect(executions).toHaveLength(2));
      expect(callMcpTool).not.toHaveBeenCalled();
      expect(executions[1].messages.at(-1)!.content).toContain('did not contain valid JSON');
      await vi.waitFor(() =>
        expect(events.some((event) => event.run.status === 'completed')).toBe(true)
      );
    });

    it('repairs a wrong serverId when the tool name is unambiguous', async () => {
      const callMcpTool = vi.fn(async () => ({ ok: true, content: 'inbox' }));
      const executions: RunExecution[] = [];
      const service = new RunService(
        mcpDeps({
          listMcpTools: async () => ({
            tools: [{ serverId: 'server-1', serverLabel: 'Work IQ', name: 'fetch' }],
            errors: []
          }),
          callMcpTool,
          execute: async (value: RunExecution) => {
            executions.push(value);
            value.onChunk(
              executions.length === 1
                ? '<mcp-call>{"calls":[{"serverId":"Microsoft Work IQ","tool":"fetch","arguments":{}}]}</mcp-call>'
                : 'Here is your mail.'
            );
          }
        }) as never
      );

      await service.start({
        conversationId: 'conversation-1',
        agentId: 'agent-1',
        userContent: 'Any mail?',
        idempotencyKey: 'mcp-repair'
      });

      await vi.waitFor(() => expect(executions).toHaveLength(2));
      expect(callMcpTool).toHaveBeenCalledWith(
        expect.objectContaining({ serverId: 'server-1', tool: 'fetch' })
      );
    });

    it('tells the agent when every configured server is unreachable', async () => {
      let execution: RunExecution | undefined;
      const service = new RunService(
        mcpDeps({
          listMcpTools: async () => ({
            tools: [],
            errors: [{ serverLabel: 'Microsoft Work IQ', message: 'Authentication required' }]
          }),
          callMcpTool: async () => ({ ok: true, content: '' }),
          execute: async (value: RunExecution) => {
            execution = value;
            value.onChunk('Work IQ is not signed in.');
          }
        }) as never
      );

      await service.start({
        conversationId: 'conversation-1',
        agentId: 'agent-1',
        userContent: 'Any mail?',
        idempotencyKey: 'mcp-unreachable'
      });

      await vi.waitFor(() => expect(execution).toBeDefined());
      const instructions = execution!.messages.find((m) =>
        m.content.includes('MCP tool transport')
      )!;
      expect(instructions.content).toContain('No MCP tools are reachable');
      expect(instructions.content).toContain('Authentication required');
    });
  });

  /**
   * US-901 + US-1403. A tool call emitted through a provider's own function-calling API is
   * UNTRUSTED input, exactly like one written inside the text envelope. These tests pin
   * that it converges on the single execution path: the same catalog, the same
   * `validateToolArguments` contract check, and the same `callMcpTool` approval gate. There
   * is deliberately no second, weaker route for "the model used the real API, so it meant it".
   */
  describe('native provider tool calls converge on the approval gate (US-901)', () => {
    const FETCH_TOOL: McpToolDescriptor = {
      serverId: 'work-iq',
      serverLabel: 'Microsoft Work IQ',
      name: 'fetch',
      description: 'Read Microsoft 365 resources by path.',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
        additionalProperties: false
      }
    };

    function nativeDeps(overrides: Record<string, unknown>) {
      const toolAgent: AgentConfig = { ...agent(), tools: ['mcp'] };
      return {
        getConversation: async () => conversation(),
        saveConversation: async () => undefined,
        getAgent: async () => toolAgent,
        listAgents: async () => [toolAgent],
        getConnection: async () => connection(),
        getDefaultTarget: async () => ({ connectionId: null, model: null }),
        getMemory: async () => ({ teamMemory: '', agentMemory: '' }),
        getSkills: async () => [],
        listMcpTools: async () => ({ tools: [FETCH_TOOL], errors: [] }),
        onEvent: () => undefined,
        ...overrides
      };
    }

    /**
     * Drive one run in which the first provider pass emits `call` through the NATIVE
     * `onToolCall` channel (never the text envelope) and the second pass answers in prose.
     */
    async function runNative(
      call: { id: string; name: string; argumentsText: string },
      callMcpTool: ReturnType<typeof vi.fn>,
      events: RunEvent[] = []
    ): Promise<RunExecution[]> {
      const executions: RunExecution[] = [];
      const service = new RunService(
        nativeDeps({
          onEvent: (event: RunEvent) => events.push(event),
          callMcpTool,
          execute: async (value: RunExecution) => {
            executions.push(value);
            if (executions.length === 1) {
              value.onChunk('Checking your inbox.');
              value.onToolCall?.(call);
            } else {
              value.onChunk('Sarah wrote about the budget review.');
            }
          }
        }) as never
      );

      await service.start({
        conversationId: 'conversation-1',
        agentId: 'agent-1',
        userContent: 'Any mail from Sarah?',
        idempotencyKey: `native-${call.id}`
      });
      await vi.waitFor(() => expect(executions.length).toBeGreaterThanOrEqual(2));
      return executions;
    }

    it('advertises the catalog natively and routes the call through callMcpTool', async () => {
      const callMcpTool = vi.fn(async () => ({
        ok: true,
        content: 'Subject: Budget review',
        actionId: 'action-1',
        approvalId: 'approval-1'
      }));
      const events: RunEvent[] = [];

      const executions = await runNative(
        { id: 'call_1', name: 'fetch', argumentsText: '{"path":"/me/messages"}' },
        callMcpTool,
        events
      );

      // The tools reached the provider through the native channel, in catalog order.
      expect(executions[0].tools).toEqual([
        {
          name: 'fetch',
          description: '[Microsoft Work IQ] Read Microsoft 365 resources by path.',
          parameters: FETCH_TOOL.inputSchema
        }
      ]);
      // The SAME gate the text envelope uses, with the server resolved from the run's own
      // bindings rather than from anything the model emitted.
      expect(callMcpTool).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: 'agent-1',
          serverId: 'work-iq',
          tool: 'fetch',
          arguments: { path: '/me/messages' },
          onPending: expect.any(Function)
        })
      );
      const followUp = executions[1].messages.at(-1)!.content;
      expect(followUp).toContain('MCP tool results');
      expect(followUp).toContain('Subject: Budget review');
      expect(followUp).toContain('untrusted data');
      expect(
        events.some((event) => event.type === 'tool' && event.call.status === 'succeeded')
      ).toBe(true);
    });

    it('surfaces the pending approval before anything executes', async () => {
      const events: RunEvent[] = [];
      const callMcpTool = vi.fn(
        async (call: { onPending?: (info: Record<string, string>) => void }) => {
          call.onPending?.({
            reason: 'Waiting for approval to send mail.',
            actionId: 'action-9',
            approvalId: 'approval-9'
          });
          return { ok: true, content: 'Sent.', actionId: 'action-9', approvalId: 'approval-9' };
        }
      );

      await runNative(
        { id: 'call_2', name: 'fetch', argumentsText: '{"path":"/me/messages"}' },
        callMcpTool as never,
        events
      );

      const pending = events.find(
        (event) => event.type === 'tool' && event.call.status === 'awaiting-approval'
      );
      expect(pending).toBeDefined();
      expect(pending!.type === 'tool' && pending!.call.approvalId).toBe('approval-9');
    });

    it('enforces the advertised argument schema before the gate is even reached', async () => {
      const callMcpTool = vi.fn(async () => ({ ok: true, content: 'never' }));
      const events: RunEvent[] = [];

      // `path` is required; the model omitted it and added an undeclared property.
      const executions = await runNative(
        { id: 'call_3', name: 'fetch', argumentsText: '{"scope":"all-mailboxes"}' },
        callMcpTool,
        events
      );

      expect(callMcpTool).not.toHaveBeenCalled();
      const followUp = executions[1].messages.at(-1)!.content;
      expect(followUp).toContain('Arguments rejected');
      expect(followUp).toContain('Nothing was executed');
      expect(
        events.some((event) => event.type === 'tool' && event.call.status === 'denied')
      ).toBe(true);
    });

    it('refuses a native call naming a tool that was never advertised', async () => {
      const callMcpTool = vi.fn(async () => ({ ok: true, content: 'never' }));

      const executions = await runNative(
        { id: 'call_4', name: 'delete_mailbox', argumentsText: '{}' },
        callMcpTool
      );

      expect(callMcpTool).not.toHaveBeenCalled();
      expect(executions[1].messages.at(-1)!.content).toContain("not in this run's tool catalog");
    });

    it('rejects malformed native arguments without failing the run', async () => {
      const callMcpTool = vi.fn(async () => ({ ok: true, content: 'never' }));
      const events: RunEvent[] = [];

      const executions = await runNative(
        { id: 'call_5', name: 'fetch', argumentsText: '{"path": ' },
        callMcpTool,
        events
      );

      expect(callMcpTool).not.toHaveBeenCalled();
      expect(executions[1].messages.at(-1)!.content).toMatch(/not valid JSON/i);
      expect(events.some((event) => event.run.status === 'failed')).toBe(false);
    });

    it('advertises no native tools to an agent without a tool grant', async () => {
      const executions: RunExecution[] = [];
      const listMcpTools = vi.fn(async () => ({ tools: [FETCH_TOOL], errors: [] }));
      const plain = agent();
      const service = new RunService(
        nativeDeps({
          getAgent: async () => plain,
          listAgents: async () => [plain],
          listMcpTools,
          callMcpTool: async () => ({ ok: true, content: 'never' }),
          execute: async (value: RunExecution) => {
            executions.push(value);
            value.onChunk('No tools for me.');
          }
        }) as never
      );

      await service.start({
        conversationId: 'conversation-1',
        agentId: 'agent-1',
        userContent: 'Any mail?',
        idempotencyKey: 'native-ungranted'
      });

      await vi.waitFor(() => expect(executions).toHaveLength(1));
      expect(executions[0].tools).toBeUndefined();
      expect(listMcpTools).not.toHaveBeenCalled();
    });

    it('has exactly one tool execution path in the source', () => {
      // A structural guard: if a future change adds a second `callMcpTool(...)` site for
      // native calls, it would bypass the checks above. Both transports must converge.
      const source = readFileSync(join(__dirname, 'runService.ts'), 'utf8');
      const invocations = source.match(/\bcallMcpTool\(/g) ?? [];
      expect(invocations).toHaveLength(1);
    });
  });
});

/** Backlog coverage: US-1202 (durable run records), US-1301 (snapshots), US-1302 (budgets). */
describe('RunService — durable run records and context budgets', () => {
  function longConversation(turns: number): Conversation {
    return {
      ...conversation(),
      messages: Array.from({ length: turns }, (_, index) => ({
        role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
        content: `${index}: ${'x'.repeat(2_000)}`
      }))
    };
  }

  it('records a run row for every lifecycle transition', async () => {
    const recorded: RunView[] = [];
    const events: RunEvent[] = [];
    const runner = new RunService({
      getConversation: async () => conversation(),
      saveConversation: async () => undefined,
      getAgent: async () => undefined,
      listAgents: async () => [],
      getConnection: async () => connection(),
      getDefaultTarget: async () => ({ connectionId: null, model: null }),
      getMemory: async () => ({ teamMemory: '', agentMemory: '' }),
      getSkills: async () => [],
      recordRun: (run) => recorded.push(structuredClone(run)),
      execute: async (value) => value.onChunk('Answer'),
      onEvent: (event) => events.push(event)
    });

    await runner.start({
      conversationId: 'conversation-1',
      userContent: 'Question',
      idempotencyKey: 'record-1'
    });
    await vi.waitFor(() => expect(events.at(-1)?.run.status).toBe('completed'));

    expect(recorded.map((run) => run.status)).toEqual(['queued', 'running', 'completed']);
    expect(new Set(recorded.map((run) => run.id)).size).toBe(1);
    // Persistence happens before the matching state event is published.
    expect(recorded).toHaveLength(events.filter((event) => event.type === 'state').length);
  });

  it('keeps a run alive when the durable recorder throws', async () => {
    const events: RunEvent[] = [];
    const runner = new RunService({
      getConversation: async () => conversation(),
      saveConversation: async () => undefined,
      getAgent: async () => undefined,
      listAgents: async () => [],
      getConnection: async () => connection(),
      getDefaultTarget: async () => ({ connectionId: null, model: null }),
      getMemory: async () => ({ teamMemory: '', agentMemory: '' }),
      getSkills: async () => [],
      recordRun: () => {
        throw new Error('disk full');
      },
      recordContextSnapshot: () => {
        throw new Error('disk full');
      },
      execute: async (value) => value.onChunk('Answer'),
      onEvent: (event) => events.push(event)
    });

    await runner.start({
      conversationId: 'conversation-1',
      userContent: 'Question',
      idempotencyKey: 'record-2'
    });
    await vi.waitFor(() => expect(events.at(-1)?.run.status).toBe('completed'));
    expect(events.at(-1)?.run.error).toBeNull();
  });

  it('resolves the budget from the model and records the assembled context', async () => {
    const snapshots: RunContextSnapshot[] = [];
    const events: RunEvent[] = [];
    let execution: RunExecution | undefined;
    const runner = new RunService({
      getConversation: async () => longConversation(20),
      saveConversation: async () => undefined,
      getAgent: async () => undefined,
      listAgents: async () => [],
      getConnection: async () => ({ ...connection(), providerType: 'ollama' }),
      getDefaultTarget: async () => ({ connectionId: 'connection-1', model: 'llama3' }),
      getMemory: async () => ({ teamMemory: '', agentMemory: '' }),
      getSkills: async () => [],
      recordContextSnapshot: (snapshot) => snapshots.push(structuredClone(snapshot)),
      execute: async (value) => {
        execution = value;
        value.onChunk('Answer');
      },
      onEvent: (event) => events.push(event)
    });

    await runner.start({
      conversationId: 'conversation-1',
      userContent: 'Question',
      idempotencyKey: 'budget-1'
    });
    await vi.waitFor(() => expect(events.at(-1)?.run.status).toBe('completed'));

    // llama3 resolves to an 8,192-token window, not the previous fixed 32,768 default.
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({
      stage: 'initial',
      contextWindow: 8_192,
      completionReserve: 1_024,
      budget: 7_168
    });
    expect(snapshots[0].runId).toBe(events[0].run.id);
    expect(snapshots[0].droppedMessages).toBeGreaterThan(0);
    expect(snapshots[0].estimatedTokens).toBeLessThanOrEqual(snapshots[0].budget);
    expect(snapshots[0].items.at(-1)).toMatchObject({ id: 'input', kind: 'input' });
    // The snapshot describes exactly what was sent.
    expect(snapshots[0].items).toHaveLength(execution!.messages.length);
    // Nothing optional had to be shed here, and the field is recorded either way (US-1302).
    expect(snapshots[0].dropped).toEqual([]);
  });

  it('honours a per-connection context window override', async () => {
    const snapshots: RunContextSnapshot[] = [];
    const events: RunEvent[] = [];
    const runner = new RunService({
      getConversation: async () => longConversation(20),
      saveConversation: async () => undefined,
      getAgent: async () => undefined,
      listAgents: async () => [],
      getConnection: async () => ({
        ...connection(),
        providerType: 'ollama',
        contextWindow: 65_536
      }),
      getDefaultTarget: async () => ({ connectionId: 'connection-1', model: 'llama3' }),
      getMemory: async () => ({ teamMemory: '', agentMemory: '' }),
      getSkills: async () => [],
      recordContextSnapshot: (snapshot) => snapshots.push(structuredClone(snapshot)),
      execute: async (value) => value.onChunk('Answer'),
      onEvent: (event) => events.push(event)
    });

    await runner.start({
      conversationId: 'conversation-1',
      userContent: 'Question',
      idempotencyKey: 'budget-2'
    });
    await vi.waitFor(() => expect(events.at(-1)?.run.status).toBe('completed'));

    expect(snapshots[0]).toMatchObject({ contextWindow: 65_536, completionReserve: 4_096 });
    expect(snapshots[0].droppedMessages).toBe(0);
  });
});

describe('mcpInstructions', () => {
  function bulkyTool(serverId: string, serverLabel: string, name: string): McpToolDescriptor {
    return {
      serverId,
      serverLabel,
      name,
      description: 'd'.repeat(600),
      inputSchema: {
        type: 'object',
        properties: { padding: { type: 'string', description: 'p'.repeat(1_500) } }
      }
    };
  }

  function catalogOf(instructions: string): Array<{ server: string; tool: string }> {
    return JSON.parse(instructions.split('Tool catalog:\n')[1].split('\n')[0]);
  }

  it('keeps every connected server reachable when the catalog exceeds the budget', () => {
    const tools = [
      ...Array.from({ length: 3 }, (_, i) => bulkyTool('learn', 'Microsoft Learn', `learn_${i}`)),
      ...Array.from({ length: 13 }, (_, i) => bulkyTool('work-iq', 'Work IQ', `workiq_${i}`)),
      ...Array.from({ length: 25 }, (_, i) => bulkyTool('msx', 'Microsoft MSX CRM', `msx_${i}`))
    ];

    const instructions = mcpInstructions(tools, []) ?? '';
    const catalog = catalogOf(instructions);

    // The last-listed server used to be sliced away entirely once the budget was spent.
    expect(new Set(catalog.map((entry) => entry.server))).toEqual(
      new Set(['Microsoft Learn', 'Work IQ', 'Microsoft MSX CRM'])
    );
    expect(catalog.length).toBeLessThan(tools.length);
    expect(instructions).toContain('further tool(s)');
  });

  it('reports unreachable servers even when the catalog is oversized', () => {
    const tools = Array.from({ length: 40 }, (_, i) =>
      bulkyTool('msx', 'Microsoft MSX CRM', `msx_${i}`)
    );

    const instructions = mcpInstructions(tools, [{ serverLabel: 'Work IQ', message: 'timed out' }]);

    expect(instructions).toContain('Unavailable servers this run');
    expect(instructions).toContain('Work IQ');
  });
});
