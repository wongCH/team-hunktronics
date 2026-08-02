import type { AgentConfig } from '@shared/types';
import type { EdgeActivity } from '@/lib/runActivity';
import { ChatView } from './ChatView';
import { TeamGraph, roleLabel } from './TeamGraph';
import { getAgentIcon } from './AgentIconPicker';

export function TeamMap({
  agents,
  selectedId,
  workingAgentIds,
  edgeActivity,
  onSelect,
  onConfigure
}: {
  agents: AgentConfig[];
  selectedId: string | null;
  workingAgentIds: ReadonlySet<string>;
  edgeActivity: ReadonlyMap<string, EdgeActivity>;
  onSelect: (id: string) => void;
  onConfigure: (id: string) => void;
}) {
  const selected = agents.find((agent) => agent.id === selectedId) ?? null;
  const manager = selected?.reportsTo
    ? agents.find((agent) => agent.id === selected.reportsTo)
    : null;

  if (agents.length === 0) {
    return (
      <div className="flex-1 grid place-items-center text-sm text-content-faint">
        Create an orchestrator to begin the team map.
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col min-[1200px]:flex-row">
      <div className="relative flex-1 min-w-0 min-h-[210px]">
        <TeamGraph
          agents={agents}
          selectedId={selectedId}
          workingAgentIds={workingAgentIds}
          edgeActivity={edgeActivity}
          onSelect={onSelect}
        />
      </div>
      {selected && (
        <aside className="h-[48%] min-h-[240px] shrink-0 border-t border-border bg-overlay/40 flex flex-col min-[1200px]:h-auto min-[1200px]:min-h-0 min-[1200px]:w-[360px] min-[1200px]:border-l min-[1200px]:border-t-0">
          <div className="px-4 py-3 border-b border-border flex items-center gap-3">
            <div className="w-10 h-10 shrink-0 rounded-lg bg-neon/10 border border-neon/30 text-neon grid place-items-center text-lg">
              {getAgentIcon(selected.icon, selected.role)}
            </div>
            <div className="min-w-0 flex-1">
              <h2 className="text-sm font-semibold truncate">{selected.name}</h2>
              <p className="text-[11px] text-content-muted truncate">
                {roleLabel(selected.role)} · {manager ? `Reports to ${manager.name}` : 'Team root'}
              </p>
            </div>
            <button
              className="btn-outline !px-2.5 !py-1.5 text-xs"
              onClick={() => onConfigure(selected.id)}
            >
              Configure
            </button>
          </div>
          <ChatView compact />
        </aside>
      )}
    </div>
  );
}
