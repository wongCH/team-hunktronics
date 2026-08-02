import { describe, expect, it } from 'vitest';
import type { Edge } from '@xyflow/react';
import { decorateEdge } from './TeamGraph';
import type { EdgeActivity } from '@/lib/runActivity';

const base: Edge = {
  id: 'jen-irene',
  source: 'jen',
  target: 'irene',
  type: 'smoothstep',
  style: { stroke: 'var(--color-borderStrong)', strokeWidth: 1 }
};

const activity = (direction: EdgeActivity['direction']): EdgeActivity => ({
  direction,
  branchRunIds: ['branch-1']
});

describe('decorateEdge', () => {
  it('leaves an idle edge untouched', () => {
    expect(decorateEdge(base, undefined)).toBe(base);
  });

  it('marches the dashes forward and points the arrow at the report when delegating', () => {
    const edge = decorateEdge(base, activity('outbound'));
    expect(edge.className).toBe('team-edge-active team-edge-outbound');
    // markerEnd sits at the target, i.e. the downstream agent receiving the task.
    expect(edge.markerEnd).toBeDefined();
    expect(edge.markerStart).toBeUndefined();
  });

  it('points the arrow back at the caller when the report answers', () => {
    const edge = decorateEdge(base, activity('inbound'));
    // `team-edge-inbound` reverses the dash animation in globals.css, so the line
    // visibly runs back up to the caller.
    expect(edge.className).toBe('team-edge-active team-edge-inbound');
    expect(edge.markerStart).toBeDefined();
    expect(edge.markerEnd).toBeUndefined();
  });

  it('shows both arrowheads when a branch is delegating and answering at once', () => {
    const edge = decorateEdge(base, activity('both'));
    expect(edge.className).toBe('team-edge-active team-edge-both');
    expect(edge.markerStart).toBeDefined();
    expect(edge.markerEnd).toBeDefined();
  });

  it('highlights an active edge without discarding its base style', () => {
    const edge = decorateEdge(base, activity('outbound'));
    expect(edge.style).toMatchObject({ stroke: 'var(--color-neon)', strokeWidth: 2 });
    expect(edge.source).toBe('jen');
    expect(edge.target).toBe('irene');
  });
});
