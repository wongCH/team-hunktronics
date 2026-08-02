import { describe, expect, it } from 'vitest';
import type { AgentConfig, AgentRole } from '@shared/types';
import { selectVisibleAgents } from './teamMapLayout';

function agent(id: string, role: AgentRole, reportsTo: string | null = null): AgentConfig {
  return {
    id,
    name: id,
    title: id,
    role,
    reportsTo,
    connectionId: null,
    model: null,
    soul: '',
    soulPath: `agents/${id}/SOUL.md`,
    tools: [],
    skills: [],
    autonomy: 'assist',
    delegatesTo: [],
    archived: false,
    createdAt: 0,
    updatedAt: 0
  };
}

/** A team of `count` specialists all reporting to `lead`, plus the root and lead. */
function largeTeam(count: number, lead = 'lead-a'): AgentConfig[] {
  return [
    agent('root', 'orchestrator'),
    agent('lead-a', 'team-lead', 'root'),
    agent('lead-b', 'team-lead', 'root'),
    ...Array.from({ length: count }, (_, i) => agent(`spec-${i}`, 'specialist', lead))
  ];
}

describe('selectVisibleAgents', () => {
  it('returns every agent when the team is at or below the 60-agent threshold', () => {
    const agents = largeTeam(57);
    expect(agents).toHaveLength(60);
    expect(selectVisibleAgents(agents, null)).toEqual(agents);
  });

  it('collapses to the root and team leads once the team exceeds the threshold', () => {
    const visible = selectVisibleAgents(largeTeam(100), null);
    expect(visible.map((a) => a.id).sort()).toEqual(['lead-a', 'lead-b', 'root']);
  });

  it('expands the direct reports of a selected team lead', () => {
    const visible = selectVisibleAgents(largeTeam(100), 'lead-a');
    const ids = visible.map((a) => a.id);
    expect(ids).toContain('root');
    expect(ids).toContain('lead-a');
    expect(ids).toContain('lead-b');
    expect(ids).toContain('spec-0');
    // Direct reports are capped so the canvas cannot be flooded.
    expect(ids.filter((id) => id.startsWith('spec-'))).toHaveLength(50);
  });

  it('keeps a selected specialist visible and expands the lead it reports to', () => {
    const visible = selectVisibleAgents(largeTeam(100), 'spec-77');
    const ids = visible.map((a) => a.id);
    expect(ids).toContain('spec-77');
    expect(ids).toContain('lead-a');
  });

  it('keeps a selected specialist visible even when its lead cannot be resolved', () => {
    const agents = [...largeTeam(100), agent('orphan', 'specialist', 'missing-lead')];
    const ids = selectVisibleAgents(agents, 'orphan').map((a) => a.id);
    expect(ids).toContain('orphan');
    expect(ids).not.toContain('spec-0');
  });
});
