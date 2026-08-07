import { useEffect, useState } from 'react';
import clsx from 'clsx';
import type { AgentConfig, AgentSchedule, SchedulePreview } from '@shared/types';
import {
  createJenniferHeartbeatSchedule,
  createWorkIqMcpServer,
  isWorkIqMcpServer,
  JENNIFER_HEARTBEAT_ID
} from '@shared/jenniferHeartbeat';
import { api } from '@/lib/api';
import { describeMissedRuns } from '@shared/background';
import { useAppStore } from '@/store/useAppStore';
import { Modal } from './Modal';
import { HeartbeatDigest } from './HeartbeatDigest';
import { RecurrenceEditor } from './RecurrenceEditor';
import { ActivityIcon, PlusIcon, RefreshIcon, TrashIcon } from './icons';

/**
 * What a schedule lost while the app was closed (US-1603).
 *
 * Shown on the row rather than in a notification, because the point is that the loss is
 * discoverable later: it is a fact about the schedule until the next launch replaces it.
 *
 * Exported prop-driven so the tests can pin the wording without the store.
 */
export function MissedRuns({ schedule }: { schedule: AgentSchedule }) {
  const summary = describeMissedRuns(schedule, (at) => new Date(at).toLocaleString());
  if (!summary) return null;
  return (
    <div className="text-[10px] text-amber-300 mt-1 max-w-48" title={summary}>
      {schedule.missedRuns === 1 ? '1 run missed' : `${schedule.missedRuns} runs missed`} while
      closed
    </div>
  );
}

function emptySchedule(agents: AgentConfig[]): AgentSchedule {
  const now = Date.now();
  return {
    id: crypto.randomUUID(),
    name: '',
    target: 'agent',
    agentId: agents[0]?.id ?? '',
    prompt: '',
    cron: '0 9 * * *',
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    toolMode: 'read-only',
    enabled: true,
    maxAttempts: 1,
    nextRunAt: now,
    lastRunAt: null,
    lastRunStatus: 'idle',
    lastError: null,
    conversationId: null,
    currentRunId: null,
    createdAt: now,
    updatedAt: now
  };
}

export function SchedulePanel() {
  const setPage = useAppStore((state) => state.setPage);
  const [schedules, setSchedules] = useState<AgentSchedule[]>([]);
  const [agents, setAgents] = useState<AgentConfig[]>([]);
  const [editing, setEditing] = useState<AgentSchedule | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [heartbeatBusy, setHeartbeatBusy] = useState(false);
  const [heartbeatNotice, setHeartbeatNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setError(null);
    try {
      const [nextSchedules, nextAgents] = await Promise.all([
        api.schedules.list(),
        api.agents.list()
      ]);
      setSchedules(nextSchedules.sort((a, b) => a.nextRunAt - b.nextRunAt));
      setAgents(nextAgents.filter((agent) => !agent.archived));
    } catch (reason) {
      setError((reason as Error).message);
    }
  };

  useEffect(() => {
    void load();
    return api.runs.onEvent((event) => {
      if (
        event.type === 'state' &&
        ['completed', 'failed', 'cancelled'].includes(event.run.status)
      ) {
        window.setTimeout(() => void load(), 80);
      }
    });
  }, []);

  const save = async (schedule: AgentSchedule) => {
    setError(null);
    try {
      setSchedules(await api.schedules.save(schedule));
      setEditing(null);
      await load();
    } catch (reason) {
      setError((reason as Error).message);
    }
  };

  const toggle = async (schedule: AgentSchedule) => {
    await save({ ...schedule, enabled: !schedule.enabled });
  };

  const runNow = async (schedule: AgentSchedule) => {
    setBusyId(schedule.id);
    setError(null);
    try {
      await api.schedules.runNow(schedule.id);
      await load();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (id: string) => {
    setSchedules(await api.schedules.delete(id));
    setEditing(null);
  };

  const setupJenniferHeartbeat = async () => {
    setHeartbeatBusy(true);
    setHeartbeatNotice(null);
    setError(null);
    try {
      const [nextAgents, nextSchedules, connections, mcpServers] = await Promise.all([
        api.agents.list(),
        api.schedules.list(),
        api.connections.list(),
        api.mcpServers.list()
      ]);
      const jenniferShell = nextAgents.find(
        (agent) => !agent.archived && agent.name.trim().toLowerCase() === 'jennifer'
      );
      if (!jenniferShell) throw new Error('Create an active agent named Jennifer first.');
      const jennifer = await api.agents.get(jenniferShell.id);
      if (!jennifer) throw new Error('Jennifer could not be loaded.');
      if (!jennifer.connectionId || !jennifer.model) {
        throw new Error('Configure Jennifer with a connection and model first.');
      }
      if (!connections.some((connection) => connection.id === jennifer.connectionId)) {
        throw new Error("Jennifer's configured connection no longer exists.");
      }
      const reports = nextAgents.filter(
        (agent) => !agent.archived && agent.reportsTo === jennifer.id
      );
      if (reports.length === 0) {
        throw new Error('Assign at least one active direct report to Jennifer first.');
      }

      const existingWorkIq = mcpServers.find(isWorkIqMcpServer);
      await api.mcpServers.save(
        existingWorkIq
          ? { ...existingWorkIq, enabled: true, updatedAt: Date.now() }
          : createWorkIqMcpServer()
      );
      const tools = [...new Set([...jennifer.tools, 'mcp', 'projects'])];
      if (tools.length !== jennifer.tools.length) {
        await api.agents.save({ ...jennifer, tools });
      }

      const existing = nextSchedules.find((schedule) => schedule.id === JENNIFER_HEARTBEAT_ID);
      await api.schedules.save(
        createJenniferHeartbeatSchedule({
          agentId: jennifer.id,
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
          existing
        })
      );
      await load();
      setHeartbeatNotice(
        `Enabled for ${jennifer.skills.length} assigned skill${jennifer.skills.length === 1 ? '' : 's'} and ${reports.length} direct report${reports.length === 1 ? '' : 's'}. Test Work IQ once in MCP Servers to complete sign-in.`
      );
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setHeartbeatBusy(false);
    }
  };

  const heartbeat = schedules.find((schedule) => schedule.id === JENNIFER_HEARTBEAT_ID);

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="px-6 py-3 border-b border-border flex items-center gap-3">
        <div className="flex-1">
          <h2 className="text-sm font-semibold">App-open schedules</h2>
          <p className="text-[11px] text-content-muted mt-0.5">
            Focused agent jobs run while this desktop application is open. Failures do not cascade.
          </p>
        </div>
        <button
          className="btn-outline !px-2.5"
          title="Refresh schedules"
          onClick={() => void load()}
        >
          <RefreshIcon className="w-4 h-4" />
        </button>
        <button
          className="btn-outline"
          title="Configure Jennifer's 30-minute heartbeat"
          onClick={() => void setupJenniferHeartbeat()}
          disabled={heartbeatBusy}
        >
          <ActivityIcon className={clsx('w-4 h-4', heartbeatBusy && 'animate-pulse')} />
          {heartbeatBusy ? 'Setting up…' : heartbeat ? 'Update heartbeat' : 'Jennifer heartbeat'}
        </button>
        <button
          className="btn-primary"
          onClick={() => setEditing(emptySchedule(agents))}
          disabled={agents.length === 0}
        >
          <PlusIcon className="w-4 h-4" /> New schedule
        </button>
      </div>

      <div className="px-6 py-2.5 border-b border-border flex items-center gap-3 text-xs">
        <span
          className={clsx(
            'w-2 h-2 rounded-full shrink-0',
            heartbeat?.enabled ? 'bg-emerald-400' : 'bg-content-faint'
          )}
        />
        <span className="font-medium">Jennifer heartbeat</span>
        <span className="chip !py-0.5">30 min</span>
        <span className="chip !py-0.5">All assigned skills</span>
        <span className="chip !py-0.5">Read-only MCP</span>
        <span className="chip !py-0.5">Team handoff</span>
        <span className="ml-auto text-content-faint">
          {heartbeat?.enabled ? 'Enabled' : heartbeat ? 'Paused' : 'Not configured'}
        </span>
      </div>

      {error && (
        <div className="mx-6 mt-3 text-xs text-red-300 bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2">
          {error}
        </div>
      )}
      {heartbeatNotice && (
        <div className="mx-6 mt-3 flex items-center gap-3 text-xs text-emerald-300 bg-emerald-500/10 border border-emerald-500/30 rounded-lg px-3 py-2">
          <span className="flex-1">{heartbeatNotice}</span>
          <button className="btn-outline !py-1" onClick={() => setPage('mcp')}>
            Open MCP Servers
          </button>
        </div>
      )}

      <div className="flex-1 min-h-0 overflow-auto px-6 py-4">
        {schedules.length === 0 ? (
          <div className="h-full grid place-items-center text-center">
            <div>
              <p className="text-sm text-content-muted">No scheduled agent work.</p>
              <p className="text-xs text-content-faint mt-1">
                Create one focused fetch, decision, and output job after configuring an agent model.
              </p>
            </div>
          </div>
        ) : (
          <div className="border border-border rounded-lg overflow-hidden">
            <table className="w-full text-xs">
              <thead className="bg-overlay border-b border-border text-content-faint">
                <tr>
                  <th className="px-4 py-2 text-left">Schedule</th>
                  <th className="px-4 py-2 text-left">Agent</th>
                  <th className="px-4 py-2 text-left">Expression</th>
                  <th className="px-4 py-2 text-left">Next run</th>
                  <th className="px-4 py-2 text-left">Last status</th>
                  <th className="px-4 py-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {schedules.map((schedule) => {
                  const agent = agents.find((candidate) => candidate.id === schedule.agentId);
                  return (
                    <tr key={schedule.id} className="border-b border-border/70 last:border-0">
                      <td className="px-4 py-3">
                        <button
                          className="text-left hover:text-neon"
                          onClick={() => setEditing(schedule)}
                        >
                          <div className="font-medium">{schedule.name}</div>
                          <div className="text-[10px] text-content-faint mt-0.5">
                            {schedule.enabled ? 'Enabled' : 'Disabled'}
                          </div>
                        </button>
                      </td>
                      <td className="px-4 py-3 text-content-muted">
                        {schedule.target === 'team'
                          ? `Whole team · ${agent?.name ?? 'Missing agent'}`
                          : (agent?.name ?? 'Missing agent')}
                        <HeartbeatDigest schedule={schedule} />
                      </td>
                      <td className="px-4 py-3 font-mono text-content-muted">
                        {schedule.cron}
                        <div className="text-[10px] text-content-faint mt-0.5">
                          {schedule.timeZone}
                        </div>
                        {schedule.toolMode === 'read-only' && (
                          <div className="text-[10px] text-content-faint mt-0.5">
                            read-only tools
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-content-muted whitespace-nowrap">
                        {schedule.enabled
                          ? new Date(schedule.nextRunAt).toLocaleString()
                          : 'Paused'}
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={clsx(
                            'chip !py-0.5 capitalize',
                            schedule.lastRunStatus === 'succeeded' &&
                              'border-emerald-500/40 text-emerald-300',
                            schedule.lastRunStatus === 'failed' && 'border-red-500/40 text-red-300',
                            schedule.lastRunStatus === 'running' && 'border-neon/40 text-neon'
                          )}
                        >
                          {schedule.lastRunStatus}
                        </span>
                        {schedule.lastError && (
                          <div
                            className="text-[10px] text-red-300 mt-1 max-w-48 truncate"
                            title={schedule.lastError}
                          >
                            {schedule.lastError}
                          </div>
                        )}
                        <MissedRuns schedule={schedule} />
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex justify-end gap-2">
                          <button
                            className="btn-outline !py-1"
                            onClick={() => void toggle(schedule)}
                          >
                            {schedule.enabled ? 'Pause' : 'Enable'}
                          </button>
                          <button
                            className="btn-primary !py-1"
                            disabled={busyId === schedule.id || Boolean(schedule.currentRunId)}
                            onClick={() => void runNow(schedule)}
                          >
                            {busyId === schedule.id || schedule.currentRunId
                              ? 'Running…'
                              : 'Run now'}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {editing && (
        <ScheduleModal
          schedule={editing}
          agents={agents}
          onClose={() => setEditing(null)}
          onSave={save}
          onDelete={schedules.some((item) => item.id === editing.id) ? remove : undefined}
        />
      )}
    </div>
  );
}

function ScheduleModal({
  schedule,
  agents,
  onClose,
  onSave,
  onDelete
}: {
  schedule: AgentSchedule;
  agents: AgentConfig[];
  onClose: () => void;
  onSave: (schedule: AgentSchedule) => Promise<void>;
  onDelete?: (id: string) => Promise<void>;
}) {
  const [draft, setDraft] = useState(schedule);
  const [preview, setPreview] = useState<SchedulePreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const isTeam = draft.target === 'team';
  const orchestrator = agents.find((candidate) => candidate.role === 'orchestrator');

  /**
   * The next occurrences are computed in the main process, which owns cron parsing and the
   * same bounds `schedules:save` enforces, so the preview can never disagree with what will
   * actually be stored.
   */
  useEffect(() => {
    let cancelled = false;
    void api.schedules
      .preview({ cron: draft.cron, timeZone: draft.timeZone })
      .then((next) => {
        if (cancelled) return;
        setPreview(next);
        setPreviewError(null);
      })
      .catch((reason: Error) => {
        if (cancelled) return;
        setPreview(null);
        setPreviewError(reason.message);
      });
    return () => {
      cancelled = true;
    };
  }, [draft.cron, draft.timeZone]);

  return (
    <Modal
      title={onDelete ? 'Edit schedule' : 'New schedule'}
      onClose={onClose}
      footer={
        <div className="flex items-center gap-2 w-full">
          {onDelete && (
            <button
              className="btn-danger !px-2.5"
              title="Delete schedule"
              onClick={() => void onDelete(schedule.id)}
            >
              <TrashIcon className="w-4 h-4" />
            </button>
          )}
          <div className="flex-1" />
          <button
            className="btn-primary"
            disabled={
              !draft.name.trim() ||
              !draft.agentId ||
              // A team heartbeat builds its own prompt from the sweep digest.
              (!isTeam && !draft.prompt.trim()) ||
              !draft.cron.trim() ||
              Boolean(previewError)
            }
            onClick={() => void onSave(draft)}
          >
            Save schedule
          </button>
        </div>
      }
    >
      <div className="space-y-4">
        <div>
          <label className="label">Name</label>
          <input
            className="field"
            autoFocus
            value={draft.name}
            onChange={(event) => setDraft({ ...draft, name: event.target.value })}
            placeholder="Daily research scan"
          />
        </div>
        <div>
          <label className="label">Target</label>
          <select
            className="field cursor-pointer"
            value={draft.target ?? 'agent'}
            onChange={(event) =>
              setDraft({
                ...draft,
                target: event.target.value === 'team' ? 'team' : 'agent',
                // A team heartbeat is always owned by the active orchestrator.
                agentId:
                  event.target.value === 'team'
                    ? (orchestrator?.id ?? draft.agentId)
                    : draft.agentId
              })
            }
          >
            <option value="agent">One agent</option>
            <option value="team">Whole team · orchestrator heartbeat</option>
          </select>
          {isTeam && (
            <p className="text-[11px] text-content-faint mt-1">
              The main process sweeps the active team graph and durable task and run state with no
              model call per agent, then asks the orchestrator to act only when the sweep finds
              stalled, failed or unassigned work.
            </p>
          )}
        </div>
        <div>
          <label className="label">{isTeam ? 'Orchestrator' : 'Agent'}</label>
          <select
            className="field cursor-pointer"
            value={draft.agentId}
            disabled={isTeam}
            onChange={(event) => setDraft({ ...draft, agentId: event.target.value })}
          >
            {(isTeam ? agents.filter((agent) => agent.role === 'orchestrator') : agents).map(
              (agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name} · {agent.role}
                </option>
              )
            )}
          </select>
        </div>
        {!isTeam && (
          <div>
            <label className="label">Focused prompt</label>
            <textarea
              className="field min-h-28"
              value={draft.prompt}
              onChange={(event) => setDraft({ ...draft, prompt: event.target.value })}
              placeholder="Fetch one input, make one decision, and write one review-ready result."
            />
          </div>
        )}
        <RecurrenceEditor
          cron={draft.cron}
          timeZone={draft.timeZone}
          onCronChange={(cron) => setDraft({ ...draft, cron })}
          onTimeZoneChange={(timeZone) => setDraft({ ...draft, timeZone })}
          preview={preview}
          previewError={previewError}
          now={Date.now()}
        />
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            className="accent-neon"
            checked={draft.enabled}
            onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })}
          />
          Enabled while the application is open
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            className="accent-neon"
            // A heartbeat only reports and delegates, so read-only is not optional for it.
            disabled={isTeam}
            checked={isTeam || draft.toolMode === 'read-only'}
            onChange={(event) =>
              setDraft({ ...draft, toolMode: event.target.checked ? 'read-only' : undefined })
            }
          />
          Restrict this schedule to tools explicitly marked read-only
        </label>
      </div>
    </Modal>
  );
}
