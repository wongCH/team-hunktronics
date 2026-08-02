import { useMemo, useState } from 'react';
import clsx from 'clsx';
import type { AgentConfig } from '@shared/types';
import { useAgentStore } from '@/store/useAgentStore';
import { useChatStore } from '@/store/useChatStore';
import { useTeamActivity } from '@/hooks/useTeamActivity';
import type { DelegationActivity } from '@/lib/runActivity';
import { TeamGraph } from './TeamGraph';
import { getAgentIcon } from './AgentIconPicker';

/** The last hop of a delegation chain: who handed work to whom. */
function lastHop(branch: DelegationActivity): { from: string; to: string } | null {
  const { agentPath } = branch;
  if (agentPath.length < 2) return null;
  return { from: agentPath[agentPath.length - 2], to: agentPath[agentPath.length - 1] };
}

function DelegationRow({
  branch,
  agentsById
}: {
  branch: DelegationActivity;
  agentsById: ReadonlyMap<string, AgentConfig>;
}) {
  const hop = lastHop(branch);
  if (!hop) return null;
  const from = agentsById.get(hop.from);
  const to = agentsById.get(hop.to);
  const inbound = branch.direction === 'inbound';
  return (
    <li className="flex items-center gap-1.5 text-[11px] text-content-muted">
      <span className={clsx('shrink-0 text-neon', inbound && 'rotate-180')} aria-hidden="true">
        →
      </span>
      <span className="truncate">
        <span className="text-content">
          {inbound ? (to?.name ?? hop.to) : (from?.name ?? hop.from)}
        </span>
        <span className="text-content-faint"> {inbound ? 'answered' : 'asked'} </span>
        <span className="text-content">
          {inbound ? (from?.name ?? hop.from) : (to?.name ?? hop.to)}
        </span>
      </span>
    </li>
  );
}

/**
 * Live team canvas for the chat page.
 *
 * The chat page previously showed no diagram at all, so delegation between agents was
 * invisible while a run was in flight. Edges animate outward while a task travels to a
 * report and reverse while the result travels back to the caller.
 */
export function TeamActivityPanel() {
  const [open, setOpen] = useState(true);
  const agents = useAgentStore((state) => state.agents);
  const selectAgent = useAgentStore((state) => state.select);
  const selectedAgentId = useChatStore((state) => state.selectedAgentId);
  const openAgentConversation = useChatStore((state) => state.openAgentConversation);
  const { workingAgentIds, edgeActivity, delegations } = useTeamActivity();

  const activeAgents = useMemo(() => agents.filter((agent) => !agent.archived), [agents]);
  const agentsById = useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agents]);
  const focused = selectedAgentId ? agentsById.get(selectedAgentId) : undefined;

  if (activeAgents.length === 0) return null;

  if (!open) {
    return (
      <aside className="hidden min-[1100px]:flex shrink-0 border-l border-border bg-overlay/30 w-12 flex-col items-center gap-3 py-3">
        <button
          className="btn-outline !px-2 !py-1.5 text-xs"
          onClick={() => setOpen(true)}
          title="Show team activity"
          aria-label="Show team activity"
        >
          ◧
        </button>
        {workingAgentIds.size > 0 && (
          <span className="relative flex h-2.5 w-2.5" role="status" aria-label="Team is working">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-neon opacity-60" />
            <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-neon" />
          </span>
        )}
      </aside>
    );
  }

  return (
    <aside className="hidden min-[1100px]:flex shrink-0 border-l border-border bg-overlay/30 flex-col w-[300px] xl:w-[380px]">
      <div className="px-3 py-2.5 border-b border-border flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <h2 className="text-xs font-semibold uppercase tracking-wide text-content-muted">
            Team activity
          </h2>
          <p className="text-[11px] text-content-faint truncate">
            {focused ? (
              <>
                {getAgentIcon(focused.icon, focused.role)} {focused.name}
              </>
            ) : (
              'No agent selected'
            )}
          </p>
        </div>
        <button
          className="btn-outline !px-2 !py-1 text-xs"
          onClick={() => setOpen(false)}
          title="Hide team activity"
          aria-label="Hide team activity"
        >
          ✕
        </button>
      </div>

      <div className="relative flex-1 min-h-[220px]">
        <TeamGraph
          agents={activeAgents}
          selectedId={selectedAgentId}
          workingAgentIds={workingAgentIds}
          edgeActivity={edgeActivity}
          onSelect={(id) => {
            selectAgent(id);
            void openAgentConversation(id);
          }}
          showControls={false}
          fitViewPadding={0.14}
        />
      </div>

      <div className="border-t border-border px-3 py-2 min-h-[46px]">
        {delegations.length > 0 ? (
          <ul className="space-y-1">
            {delegations.slice(0, 4).map((branch) => (
              <DelegationRow key={branch.branchRunId} branch={branch} agentsById={agentsById} />
            ))}
          </ul>
        ) : (
          <p className="text-[11px] text-content-faint">
            {workingAgentIds.size > 0 ? 'Working…' : 'Idle — no delegation in flight.'}
          </p>
        )}
      </div>
    </aside>
  );
}
