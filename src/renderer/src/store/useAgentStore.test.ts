import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentConfig } from '@shared/types';

const mocks = vi.hoisted(() => ({
  saveAgent: vi.fn(),
  getAgent: vi.fn()
}));

vi.mock('@/lib/api', () => ({
  api: {
    agents: {
      get: mocks.getAgent,
      save: mocks.saveAgent
    }
  }
}));

import { useAgentStore } from './useAgentStore';

function agent(overrides: Partial<AgentConfig>): AgentConfig {
  return {
    id: 'root',
    name: 'Root',
    title: 'Orchestrator',
    role: 'orchestrator',
    reportsTo: null,
    connectionId: null,
    model: null,
    soul: '',
    tools: [],
    skills: [],
    autonomy: 'draft',
    delegatesTo: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  };
}

describe('useAgentStore', () => {
  beforeEach(() => {
    mocks.saveAgent.mockReset();
    useAgentStore.setState({ agents: [], selectedId: null, loaded: false });
  });

  it('creates a sub-agent under the selected manager', async () => {
    const root = agent({});
    const lead = agent({
      id: 'lead',
      name: 'Lead',
      role: 'team-lead',
      reportsTo: root.id
    });
    useAgentStore.setState({ agents: [root, lead], loaded: true });
    mocks.saveAgent.mockImplementation(async (created: AgentConfig) => [root, lead, created]);

    const created = await useAgentStore.getState().createAgent({
      role: 'specialist',
      icon: '🔍',
      name: 'Researcher',
      reportsTo: lead.id
    });

    expect(created).toMatchObject({
      name: 'Researcher',
      icon: '🔍',
      role: 'specialist',
      reportsTo: lead.id
    });
    expect(mocks.saveAgent).toHaveBeenCalledWith(created);
  });

  /**
   * Onboarding creates the orchestrator right after a model is chosen, so the wiring has to
   * survive creation. An agent saved with a null model would look ready on the team map and
   * then fail on its first run.
   */
  it('wires a new agent to the connection and model it was created with', async () => {
    mocks.saveAgent.mockImplementation(async (created: AgentConfig) => [created]);

    const created = await useAgentStore.getState().createAgent({
      role: 'orchestrator',
      name: 'Riley',
      connectionId: 'connection-1',
      model: 'gpt-4o'
    });

    expect(created).toMatchObject({ connectionId: 'connection-1', model: 'gpt-4o' });
  });

  it('leaves an agent unwired when no model was chosen', async () => {
    mocks.saveAgent.mockImplementation(async (created: AgentConfig) => [created]);

    const created = await useAgentStore.getState().createAgent({ role: 'orchestrator' });

    expect(created.connectionId).toBeNull();
    expect(created.model).toBeNull();
  });
});
