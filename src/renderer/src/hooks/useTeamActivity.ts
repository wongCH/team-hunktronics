import { useEffect, useMemo, useState } from 'react';
import { api } from '@/lib/api';
import {
  applyRunEvent,
  EMPTY_TEAM_ACTIVITY,
  getEdgeActivity,
  getWorkingAgentIds,
  seedActivity,
  type DelegationActivity,
  type EdgeActivity,
  type TeamActivityState
} from '@/lib/runActivity';

export interface TeamActivity {
  /** Agents with a queued or running run — drives the pulsing "working" dot. */
  workingAgentIds: ReadonlySet<string>;
  /** Keyed `${parentAgentId}-${childAgentId}`; drives the animated edges. */
  edgeActivity: ReadonlyMap<string, EdgeActivity>;
  /**
   * In-flight delegation branches. Exposed as structured data because agent ids may
   * themselves contain `-`, so edge keys must never be split to recover the endpoints.
   */
  delegations: DelegationActivity[];
}

/**
 * Live delegation activity for the team canvas: who is working, and which manager→report
 * edges currently carry an outbound task or an inbound result.
 *
 * Safe to mount in several places at once — each caller keeps its own subscription and
 * the state is derived entirely from the run event stream.
 */
export function useTeamActivity(): TeamActivity {
  const [state, setState] = useState<TeamActivityState>(EMPTY_TEAM_ACTIVITY);

  useEffect(() => {
    let mounted = true;
    const unsubscribe = api.runs.onEvent((event) => {
      if (!mounted) return;
      setState((current) => applyRunEvent(current, event));
    });
    void api.runs.listActive().then((runs) => {
      if (!mounted) return;
      setState((current) => seedActivity(current, runs));
    });
    return () => {
      mounted = false;
      unsubscribe();
    };
  }, []);

  const workingAgentIds = useMemo(() => getWorkingAgentIds(state.runs), [state.runs]);
  const edgeActivity = useMemo(() => getEdgeActivity(state.branches), [state.branches]);
  const delegations = useMemo(() => [...state.branches.values()], [state.branches]);

  return { workingAgentIds, edgeActivity, delegations };
}
