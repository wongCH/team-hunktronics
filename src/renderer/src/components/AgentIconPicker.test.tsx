import { describe, expect, it } from 'vitest';
import { DEFAULT_AGENT_ICONS } from '@shared/types';
import { getAgentIcon } from './AgentIconPicker';

// This spec deliberately lives in a `.tsx` file: it guards a helper exported from a
// `.tsx` module, and it is the regression test for the vitest `include` glob, which
// previously matched only `.test.ts` and so silently skipped every renderer spec.
describe('getAgentIcon', () => {
  it('prefers an explicitly chosen icon over the role default', () => {
    expect(getAgentIcon('💻', 'specialist')).toBe('💻');
    expect(getAgentIcon('💻', 'orchestrator')).toBe('💻');
  });

  it('falls back to the role default when no icon is set', () => {
    expect(getAgentIcon(undefined, 'orchestrator')).toBe(DEFAULT_AGENT_ICONS.orchestrator);
    expect(getAgentIcon(undefined, 'team-lead')).toBe(DEFAULT_AGENT_ICONS['team-lead']);
    expect(getAgentIcon(undefined, 'specialist')).toBe(DEFAULT_AGENT_ICONS.specialist);
  });

  it('returns a distinct default for every role', () => {
    const defaults = Object.values(DEFAULT_AGENT_ICONS);
    expect(new Set(defaults).size).toBe(defaults.length);
  });
});
