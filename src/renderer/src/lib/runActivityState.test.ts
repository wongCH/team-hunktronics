import { describe, expect, it } from 'vitest';
import type { RunEvent, RunStatus, RunView } from '@shared/types';
import {
  applyRunEvent,
  EMPTY_TEAM_ACTIVITY,
  getEdgeActivity,
  getWorkingAgentIds,
  seedActivity
} from './runActivity';

function run(id: string, overrides: Partial<RunView> = {}): RunView {
  return {
    id,
    streamId: `stream-${id}`,
    idempotencyKey: `key-${id}`,
    conversationId: 'conversation-1',
    agentId: id,
    connectionId: 'connection-1',
    model: 'model-1',
    status: 'running' as RunStatus,
    error: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  };
}

const delegated = (
  direction: 'outbound' | 'inbound',
  agentPath: string[],
  overrides: Partial<RunView> = {}
): RunEvent => ({
  type: 'delegation',
  run: run('branch-1', { parentRunId: 'root-1', rootRunId: 'root-1', ...overrides }),
  direction,
  agentPath
});

describe('applyRunEvent', () => {
  it('tracks which agents are working from state events', () => {
    let state = applyRunEvent(EMPTY_TEAM_ACTIVITY, {
      type: 'state',
      run: run('jen', { status: 'running' })
    });
    state = applyRunEvent(state, { type: 'state', run: run('irene', { status: 'queued' }) });

    expect([...getWorkingAgentIds(state.runs)].sort()).toEqual(['irene', 'jen']);
  });

  it('drops an agent from the working set once its run finishes', () => {
    let state = applyRunEvent(EMPTY_TEAM_ACTIVITY, {
      type: 'state',
      run: run('jen', { status: 'running' })
    });
    state = applyRunEvent(state, {
      type: 'state',
      run: run('jen', { status: 'completed', updatedAt: 2 })
    });

    expect(getWorkingAgentIds(state.runs).has('jen')).toBe(false);
  });

  it('lights the caller→report edge outbound while a task is delegated', () => {
    const state = applyRunEvent(EMPTY_TEAM_ACTIVITY, delegated('outbound', ['jen', 'irene']));
    const edges = getEdgeActivity(state.branches);

    expect(edges.get('jen-irene')?.direction).toBe('outbound');
  });

  it('reverses the same edge to inbound when the report answers', () => {
    let state = applyRunEvent(EMPTY_TEAM_ACTIVITY, delegated('outbound', ['jen', 'irene']));
    state = applyRunEvent(state, delegated('inbound', ['jen', 'irene']));

    expect(getEdgeActivity(state.branches).get('jen-irene')?.direction).toBe('inbound');
  });

  it('lights every hop of a multi-level delegation chain', () => {
    const state = applyRunEvent(
      EMPTY_TEAM_ACTIVITY,
      delegated('outbound', ['jen', 'stuard', 'samuel'])
    );
    const edges = getEdgeActivity(state.branches);

    expect(edges.get('jen-stuard')?.direction).toBe('outbound');
    expect(edges.get('stuard-samuel')?.direction).toBe('outbound');
  });

  it('clears the edge once the delegated branch finishes', () => {
    let state = applyRunEvent(EMPTY_TEAM_ACTIVITY, delegated('inbound', ['jen', 'irene']));
    state = applyRunEvent(state, {
      type: 'state',
      run: run('branch-1', {
        status: 'completed',
        parentRunId: 'root-1',
        rootRunId: 'root-1',
        updatedAt: 5
      })
    });

    expect(getEdgeActivity(state.branches).size).toBe(0);
  });

  it('clears every branch of a root run when the root finishes', () => {
    let state = applyRunEvent(
      EMPTY_TEAM_ACTIVITY,
      delegated('outbound', ['jen', 'irene'], { id: 'branch-1' })
    );
    state = applyRunEvent(state, {
      type: 'delegation',
      run: run('branch-2', { parentRunId: 'root-1', rootRunId: 'root-1' }),
      direction: 'outbound',
      agentPath: ['jen', 'bob']
    });
    expect(getEdgeActivity(state.branches).size).toBe(2);

    state = applyRunEvent(state, {
      type: 'state',
      run: run('root-1', { status: 'completed', rootRunId: 'root-1', updatedAt: 9 })
    });

    expect(getEdgeActivity(state.branches).size).toBe(0);
  });

  it('ignores chunk events for activity purposes', () => {
    const state = applyRunEvent(EMPTY_TEAM_ACTIVITY, {
      type: 'chunk',
      run: run('jen'),
      delta: 'hello'
    });

    expect(state.runs.size).toBe(0);
    expect(state.branches.size).toBe(0);
  });
});

describe('seedActivity', () => {
  it('reconstructs in-flight delegations for a panel mounted mid-run', () => {
    const state = seedActivity(EMPTY_TEAM_ACTIVITY, [
      run('root-1', { agentId: 'jen', rootRunId: 'root-1' }),
      run('branch-1', { agentId: 'irene', parentRunId: 'root-1', rootRunId: 'root-1' })
    ]);

    expect(getEdgeActivity(state.branches).get('jen-irene')?.direction).toBe('outbound');
    expect([...getWorkingAgentIds(state.runs)].sort()).toEqual(['irene', 'jen']);
  });

  it('does not overwrite a live inbound branch with a reconstructed outbound one', () => {
    const live = applyRunEvent(EMPTY_TEAM_ACTIVITY, delegated('inbound', ['jen', 'irene']));

    const state = seedActivity(live, [
      run('root-1', { agentId: 'jen', rootRunId: 'root-1' }),
      run('branch-1', { agentId: 'irene', parentRunId: 'root-1', rootRunId: 'root-1' })
    ]);

    expect(getEdgeActivity(state.branches).get('jen-irene')?.direction).toBe('inbound');
  });
});
