import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentConfig, ToolEvidence } from '@shared/types';

vi.mock('@/lib/api', () => ({ api: {} }));

import { EvidenceList } from './PolicyPanel';

/**
 * Backlog coverage: US-1403 tool evidence, the renderer surface.
 *
 * Evidence is a verbatim record of what a third-party server sent an agent. Two things have
 * to hold every time it is drawn: it reaches the DOM as inert text, because tool output is
 * the least trustworthy content on the screen; and a record that was shortened when it was
 * captured says so, because an excerpt that silently looked complete would misrepresent
 * what the agent was actually told.
 */
function evidence(patch: Partial<ToolEvidence> = {}): ToolEvidence {
  return {
    id: 'evidence-1',
    runId: 'run-1',
    agentId: 'agent-1',
    actionId: 'action-1',
    serverId: 'server-1',
    tool: 'search_docs',
    ok: true,
    content: 'Three matching documents were found.',
    truncated: false,
    createdAt: 1_000,
    expiresAt: 1_000 + 24 * 60 * 60 * 1000,
    ...patch
  };
}

const agents: AgentConfig[] = [
  {
    id: 'agent-1',
    name: 'Researcher',
    title: 'Specialist',
    role: 'specialist',
    reportsTo: 'root',
    connectionId: 'c',
    model: 'm',
    soul: '',
    tools: [],
    skills: [],
    autonomy: 'draft',
    delegatesTo: [],
    createdAt: 1,
    updatedAt: 1
  }
];

function list(records: ToolEvidence[], now = 1_000): string {
  return renderToStaticMarkup(<EvidenceList evidence={records} agents={agents} now={now} />);
}

describe('tool evidence surface (US-1403)', () => {
  it('shows what the tool returned, against the tool and the agent that asked', () => {
    const html = list([evidence()]);

    expect(html).toContain('Three matching documents were found.');
    expect(html).toContain('search_docs');
    expect(html).toContain('Researcher');
    expect(html).toContain('server-1');
  });

  it('renders tool output as inert text, never as markup', () => {
    const html = list([
      evidence({ content: '<img src=x onerror=alert(1)><script>alert(2)</script>' })
    ]);

    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('says when the agent received a shortened result', () => {
    const html = list([evidence({ truncated: true })]);

    expect(html).toContain('Truncated when it was captured');
    // The point of the notice is that the agent saw the same shortened text.
    expect(html).toContain('the agent received this same shortened text');
  });

  it('does not claim truncation when the result was complete', () => {
    expect(list([evidence()])).not.toContain('Truncated');
  });

  it('distinguishes a failed call from a successful one', () => {
    expect(list([evidence({ ok: false, content: 'The server returned 500.' })])).toContain('error');
    expect(list([evidence()])).toContain('result');
  });

  it('states how long a record has left, so stale evidence is obvious', () => {
    const now = 1_000;
    const html = list([evidence({ createdAt: now, expiresAt: now + 3 * 60 * 60 * 1000 })], now);

    expect(html).toContain('expires in 3h');
    expect(html).toContain('just now');
  });

  it('explains an empty list rather than showing nothing at all', () => {
    const html = list([]);

    expect(html).toContain('No tool results have been captured yet');
    expect(html).toContain('24 hours');
  });

  it('falls back to the agent id when the agent is gone', () => {
    expect(list([evidence({ agentId: 'deleted-agent' })])).toContain('deleted-agent');
  });

  it('escapes a tool name chosen by the remote server', () => {
    const html = list([evidence({ tool: '<b>evil</b>' })]);

    expect(html).not.toContain('<b>evil</b>');
    expect(html).toContain('&lt;b&gt;evil&lt;/b&gt;');
  });
});
