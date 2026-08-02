import { useMemo } from 'react';
import dagre from '@dagrejs/dagre';
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps
} from '@xyflow/react';
import clsx from 'clsx';
import type { AgentConfig } from '@shared/types';
import type { EdgeActivity } from '@/lib/runActivity';
import { selectVisibleAgents } from '@/lib/teamMapLayout';
import { getAgentIcon } from './AgentIconPicker';

const NODE_WIDTH = 224;
const NODE_HEIGHT = 92;

interface AgentNodeData extends Record<string, unknown> {
  agent: AgentConfig;
  selected: boolean;
  working: boolean;
}

export function roleLabel(role: AgentConfig['role']): string {
  if (role === 'team-lead') return 'Team lead';
  return role[0].toUpperCase() + role.slice(1);
}

function AgentNode({ data }: NodeProps<Node<AgentNodeData>>) {
  const { agent, selected, working } = data;
  return (
    <div
      className={clsx(
        'relative w-[224px] h-[92px] rounded-lg border bg-surface px-3 py-2.5 shadow-lg transition-colors',
        working
          ? 'border-neon shadow-neon'
          : selected
            ? 'border-neon shadow-neon-sm'
            : 'border-border hover:border-borderStrong'
      )}
    >
      {working && (
        <span
          className="absolute right-2.5 top-2.5 flex h-2.5 w-2.5"
          role="status"
          aria-label={`${agent.name} is working`}
          title="Working"
        >
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-neon opacity-60" />
          <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-neon" />
        </span>
      )}
      <Handle
        type="target"
        position={Position.Top}
        className="!w-2 !h-2 !bg-content-faint !border-0"
      />
      <div className="flex items-center gap-3 h-full">
        <div
          className={clsx(
            'w-11 h-11 shrink-0 rounded-lg grid place-items-center text-lg border',
            agent.role === 'orchestrator'
              ? 'bg-neon/15 text-neon border-neon/40'
              : agent.role === 'team-lead'
                ? 'bg-white/10 text-content border-borderStrong'
                : 'bg-white/5 text-content-muted border-border'
          )}
        >
          {getAgentIcon(agent.icon, agent.role)}
        </div>
        <div className="min-w-0">
          <div className="font-semibold text-sm truncate">{agent.name}</div>
          <div className="text-[11px] text-content-muted truncate">{agent.title}</div>
          <div className="text-[10px] text-content-faint mt-1">{roleLabel(agent.role)}</div>
        </div>
      </div>
      <Handle type="source" position={Position.Bottom} className="!w-2 !h-2 !bg-neon !border-0" />
    </div>
  );
}

const nodeTypes = { agent: AgentNode };

function layoutTeam(
  agents: AgentConfig[],
  selectedId: string | null
): { nodes: Node<AgentNodeData>[]; edges: Edge[] } {
  const graph = new dagre.graphlib.Graph();
  graph.setDefaultEdgeLabel(() => ({}));
  graph.setGraph({ rankdir: 'TB', ranksep: 72, nodesep: 40, marginx: 32, marginy: 32 });
  agents.forEach((agent) => graph.setNode(agent.id, { width: NODE_WIDTH, height: NODE_HEIGHT }));
  agents.forEach((agent) => {
    if (agent.reportsTo && agents.some((candidate) => candidate.id === agent.reportsTo)) {
      graph.setEdge(agent.reportsTo, agent.id);
    }
  });
  dagre.layout(graph);

  const nodes = agents.map<Node<AgentNodeData>>((agent) => {
    const position = graph.node(agent.id) as { x: number; y: number };
    return {
      id: agent.id,
      type: 'agent',
      position: { x: position.x - NODE_WIDTH / 2, y: position.y - NODE_HEIGHT / 2 },
      data: { agent, selected: agent.id === selectedId, working: false },
      draggable: false
    };
  });
  const edges = agents
    .filter(
      (agent) => agent.reportsTo && agents.some((candidate) => candidate.id === agent.reportsTo)
    )
    .map<Edge>((agent) => ({
      id: `${agent.reportsTo}-${agent.id}`,
      source: agent.reportsTo!,
      target: agent.id,
      type: 'smoothstep',
      style: {
        stroke:
          agent.id === selectedId || agent.reportsTo === selectedId
            ? 'var(--color-neon)'
            : 'var(--color-borderStrong)',
        strokeWidth: agent.id === selectedId || agent.reportsTo === selectedId ? 2 : 1
      }
    }));
  return { nodes, edges };
}

const ARROW = { type: MarkerType.ArrowClosed, color: 'var(--color-neon)', width: 18, height: 18 };

/**
 * Decorate a manager→report edge with its current delegation state.
 *
 * The dashes march along the path (see `team-edge-*` in globals.css) and the arrowhead
 * shows which way work is flowing: `markerEnd` while a task travels down to the report,
 * `markerStart` while the result travels back up to the caller.
 */
export function decorateEdge(edge: Edge, activity: EdgeActivity | undefined): Edge {
  if (!activity) return edge;
  return {
    ...edge,
    className: `team-edge-active team-edge-${activity.direction}`,
    style: { ...edge.style, stroke: 'var(--color-neon)', strokeWidth: 2 },
    markerEnd:
      activity.direction === 'outbound' || activity.direction === 'both' ? ARROW : undefined,
    markerStart:
      activity.direction === 'inbound' || activity.direction === 'both' ? ARROW : undefined
  };
}

/**
 * The team canvas on its own, with no detail panel. `TeamMap` composes this with an
 * inspector aside; the chat page embeds it bare so it does not nest a second `ChatView`.
 */
export function TeamGraph({
  agents,
  selectedId,
  workingAgentIds,
  edgeActivity,
  onSelect,
  showControls = true,
  fitViewPadding = 0.2
}: {
  agents: AgentConfig[];
  selectedId: string | null;
  workingAgentIds: ReadonlySet<string>;
  edgeActivity: ReadonlyMap<string, EdgeActivity>;
  onSelect: (id: string) => void;
  showControls?: boolean;
  fitViewPadding?: number;
}) {
  const visibleAgents = useMemo(
    () => selectVisibleAgents(agents, selectedId),
    [agents, selectedId]
  );
  const topology = useMemo(
    () => layoutTeam(visibleAgents, selectedId),
    [visibleAgents, selectedId]
  );
  const nodes = useMemo(
    () =>
      topology.nodes.map((node) => ({
        ...node,
        data: { ...node.data, working: workingAgentIds.has(node.id) }
      })),
    [topology.nodes, workingAgentIds]
  );
  const edges = useMemo(
    () => topology.edges.map((edge) => decorateEdge(edge, edgeActivity.get(edge.id))),
    [topology.edges, edgeActivity]
  );

  return (
    <>
      {visibleAgents.length < agents.length && (
        <div className="absolute z-10 m-3 rounded-lg border border-border bg-surface px-3 py-2 text-xs text-content-muted shadow-lg">
          Showing {visibleAgents.length} of {agents.length} agents. Select an agent to open its
          branch.
        </div>
      )}
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        fitView
        fitViewOptions={{ padding: fitViewPadding }}
        minZoom={0.2}
        maxZoom={1.6}
        nodesConnectable={false}
        nodesDraggable={false}
        onNodeClick={(_event, node) => onSelect(node.id)}
        proOptions={{ hideAttribution: true }}
      >
        <Background gap={22} size={1} color="var(--color-border)" />
        {showControls && <Controls showInteractive={false} />}
      </ReactFlow>
    </>
  );
}
