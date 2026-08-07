import { useEffect, useMemo, useState } from 'react';
import clsx from 'clsx';
import type { AgentTask, Project, Swimlane, TaskPriority, TaskStatus } from '@shared/types';
import { api } from '@/lib/api';
import { useAgentStore } from '@/store/useAgentStore';
import { useAppStore } from '@/store/useAppStore';
import { useChatStore } from '@/store/useChatStore';
import { Modal } from '@/components/Modal';
import { EditIcon, PlusIcon, RefreshIcon, TrashIcon } from '@/components/icons';
import { PipelinePanel } from '@/components/PipelinePanel';
import { buildWikiArchiveNote, type ArchiveDetails } from '@/lib/wikiArchiveNote';

const COLUMNS: Array<{ id: TaskStatus; label: string }> = [
  { id: 'backlog', label: 'Backlog' },
  { id: 'in-progress', label: 'In progress' },
  { id: 'review', label: 'Review' },
  { id: 'done', label: 'Done' }
];

const PRIORITY_STYLE: Record<TaskPriority, string> = {
  low: 'bg-content-faint',
  medium: 'bg-neon',
  high: 'bg-amber-400',
  urgent: 'bg-red-400'
};

function emptyTask(
  status: TaskStatus,
  projectId: string | null,
  swimlaneId: string | null
): AgentTask {
  const now = Date.now();
  return {
    id: crypto.randomUUID(),
    title: '',
    description: '',
    status,
    priority: 'medium',
    projectId,
    swimlaneId,
    agentId: null,
    conversationId: null,
    currentRunId: null,
    lastError: null,
    sortOrder: Number.NaN,
    createdAt: now,
    updatedAt: now
  };
}

function emptyProject(): Project {
  const now = Date.now();
  return {
    id: crypto.randomUUID(),
    name: '',
    description: '',
    repo: null,
    icon: null,
    color: null,
    archived: false,
    sortOrder: Number.NaN,
    createdAt: now,
    updatedAt: now
  };
}

function emptySwimlane(projectId: string): Swimlane {
  const now = Date.now();
  return {
    id: crypto.randomUUID(),
    projectId,
    name: '',
    sortOrder: Number.NaN,
    createdAt: now,
    updatedAt: now
  };
}

/** Sentinel `openBoard` value for the board holding cards with no project. */
const UNFILED = '__unfiled__';

export function TasksPage() {
  const [view, setView] = useState<'board' | 'pipelines'>('board');
  const { agents, init: initAgents } = useAgentStore();
  const setPage = useAppStore((state) => state.setPage);
  const { init: initChat, selectConversation } = useChatStore();
  const [projects, setProjects] = useState<Project[]>([]);
  const [tasks, setTasks] = useState<AgentTask[]>([]);
  const [swimlanes, setSwimlanes] = useState<Swimlane[]>([]);
  /** null = the projects landing grid; otherwise the open project's (or Unfiled's) board. */
  const [openBoard, setOpenBoard] = useState<string | null>(null);
  const [projectEditor, setProjectEditor] = useState<Project | null>(null);
  const [laneEditor, setLaneEditor] = useState<Swimlane | null>(null);
  const [wikiNote, setWikiNote] = useState<{ text: string; vaultPath: string | null } | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [selected, setSelected] = useState<AgentTask | null>(null);
  const [creating, setCreating] = useState<{
    status: TaskStatus;
    swimlaneId: string | null;
  } | null>(null);
  const [filterAgentId, setFilterAgentId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setError(null);
    try {
      const [nextProjects, nextTasks, nextLanes] = await Promise.all([
        api.projects.list(),
        api.tasks.list(),
        api.swimlanes.list()
      ]);
      setProjects(nextProjects);
      setTasks(nextTasks);
      setSwimlanes(nextLanes);
      setOpenBoard((current) =>
        current === UNFILED || (current && nextProjects.some((project) => project.id === current))
          ? current
          : null
      );
    } catch (reason) {
      setError((reason as Error).message);
    }
  };

  useEffect(() => {
    void initAgents();
    void initChat();
    void load();
    return api.runs.onEvent((event) => {
      if (
        event.type === 'state' &&
        ['completed', 'failed', 'cancelled'].includes(event.run.status)
      ) {
        window.setTimeout(() => void load(), 50);
      }
    });
  }, [initAgents, initChat]);

  const boardProjectId = openBoard && openBoard !== UNFILED ? openBoard : null;
  const openProject = boardProjectId
    ? (projects.find((project) => project.id === boardProjectId) ?? null)
    : null;
  const visibleTasks = useMemo(
    () =>
      tasks.filter(
        (task) =>
          task.projectId === boardProjectId && (!filterAgentId || task.agentId === filterAgentId)
      ),
    [tasks, boardProjectId, filterAgentId]
  );
  const projectLanes = useMemo(
    () => swimlanes.filter((lane) => lane.projectId === boardProjectId),
    [swimlanes, boardProjectId]
  );

  const save = async (task: AgentTask) => {
    setError(null);
    try {
      const next = await api.tasks.save(task);
      setTasks(next);
      setSelected((current) =>
        current?.id === task.id ? (next.find((item) => item.id === task.id) ?? null) : current
      );
      setCreating(null);
    } catch (reason) {
      setError((reason as Error).message);
    }
  };

  const move = async (taskId: string, status: TaskStatus, swimlaneId: string | null) => {
    const task = tasks.find((item) => item.id === taskId);
    if (!task || (task.status === status && task.swimlaneId === swimlaneId)) return;
    setTasks(await api.tasks.move(taskId, { status, projectId: boardProjectId, swimlaneId }));
  };

  const saveProject = async (project: Project) => {
    setError(null);
    try {
      const next = await api.projects.save({ ...project, updatedAt: Date.now() });
      setProjects(next);
      setOpenBoard(project.id);
      setProjectEditor(null);
    } catch (reason) {
      setError((reason as Error).message);
    }
  };

  const removeProject = async (id: string) => {
    setProjects(await api.projects.delete(id));
    setOpenBoard(null);
    setProjectEditor(null);
    setTasks(await api.tasks.list());
  };

  const archiveProject = async (project: Project, form: ArchiveDetails, prepareWiki: boolean) => {
    setError(null);
    try {
      setProjects(await api.projects.save({ ...project, archived: true, updatedAt: Date.now() }));
      setProjectEditor(null);
      if (openBoard === project.id) setOpenBoard(null);
      if (prepareWiki) {
        const status = await api.llmWiki.status().catch(() => null);
        setWikiNote({ text: buildWikiArchiveNote(project, form), vaultPath: status?.path ?? null });
      }
    } catch (reason) {
      setError((reason as Error).message);
    }
  };

  const restoreProject = async (project: Project) => {
    setError(null);
    try {
      setProjects(await api.projects.save({ ...project, archived: false, updatedAt: Date.now() }));
      setProjectEditor(null);
    } catch (reason) {
      setError((reason as Error).message);
    }
  };

  const saveLane = async (lane: Swimlane) => {
    setError(null);
    try {
      setSwimlanes(await api.swimlanes.save({ ...lane, updatedAt: Date.now() }));
      setLaneEditor(null);
    } catch (reason) {
      setError((reason as Error).message);
    }
  };

  const removeLane = async (id: string) => {
    setSwimlanes(await api.swimlanes.delete(id));
    setLaneEditor(null);
    setTasks(await api.tasks.list());
  };

  const start = async (task: AgentTask) => {
    setBusyId(task.id);
    setError(null);
    try {
      await api.tasks.start(task.id);
      await load();
      setSelected(null);
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (id: string) => {
    setTasks(await api.tasks.delete(id));
    setSelected(null);
  };

  const openConversation = (task: AgentTask) => {
    if (!task.conversationId) return;
    selectConversation(task.conversationId);
    setPage('chat');
  };

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-base">
      <div className="app-drag h-11 shrink-0" />
      <header className="px-6 pb-4 border-b border-border flex items-end gap-4">
        <div className="flex-1 min-w-0">
          {view === 'board' && openBoard !== null ? (
            <>
              <button
                className="text-xs text-content-faint hover:text-content mb-1"
                onClick={() => setOpenBoard(null)}
              >
                ← Projects
              </button>
              <h1 className="text-xl font-semibold truncate">
                {openBoard === UNFILED ? 'Unfiled' : (openProject?.name ?? '')}
              </h1>
              <p className="text-xs text-content-muted mt-1 truncate">
                {openBoard === UNFILED
                  ? 'Cards not assigned to a project.'
                  : openProject?.description || 'No description yet.'}
              </p>
            </>
          ) : (
            <>
              <h1 className="text-xl font-semibold">Projects</h1>
              <p className="text-xs text-content-muted mt-1">
                Agent-declared work. Open a project for its Kanban board.
              </p>
            </>
          )}
        </div>
        {view === 'board' && (
          <>
            {openBoard !== null && (
              <select
                className="field !w-52 !py-1.5 cursor-pointer"
                value={filterAgentId ?? ''}
                onChange={(event) => setFilterAgentId(event.target.value || null)}
              >
                <option value="">All agents</option>
                {agents.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.name}
                  </option>
                ))}
              </select>
            )}
            <button className="btn-outline !px-2.5" title="Refresh" onClick={() => void load()}>
              <RefreshIcon className="w-4 h-4" />
            </button>
            {openBoard === null ? (
              <button className="btn-primary" onClick={() => setProjectEditor(emptyProject())}>
                <PlusIcon className="w-4 h-4" /> New project
              </button>
            ) : (
              <>
                {openBoard !== UNFILED && (
                  <>
                    <button
                      className="btn-outline"
                      onClick={() => openProject && setProjectEditor(openProject)}
                    >
                      Edit project
                    </button>
                    <button
                      className="btn-outline"
                      onClick={() => boardProjectId && setLaneEditor(emptySwimlane(boardProjectId))}
                    >
                      <PlusIcon className="w-4 h-4" /> Add Swim Lane
                    </button>
                  </>
                )}
                <button
                  className="btn-primary"
                  onClick={() => setCreating({ status: 'backlog', swimlaneId: null })}
                >
                  <PlusIcon className="w-4 h-4" /> New task
                </button>
              </>
            )}
          </>
        )}
      </header>

      <div className="px-6 py-2 border-b border-border flex gap-1">
        {(['board', 'pipelines'] as const).map((item) => (
          <button
            key={item}
            className={clsx(
              'px-3 py-1.5 rounded-md text-xs capitalize transition-colors',
              view === item ? 'bg-neon/15 text-neon' : 'text-content-muted hover:text-content'
            )}
            onClick={() => setView(item)}
          >
            {item}
          </button>
        ))}
      </div>

      {error && (
        <div className="mx-6 mt-3 text-xs text-red-300 bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2">
          {error}
        </div>
      )}

      {view === 'pipelines' ? (
        <PipelinePanel agents={agents} />
      ) : openBoard === null ? (
        <div className="flex-1 min-h-0 overflow-y-auto p-6">
          <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-3">
            {projects
              .filter((project) => !project.archived)
              .map((project) => {
                const count = tasks.filter((task) => task.projectId === project.id).length;
                return (
                  <button
                    key={project.id}
                    className="panel bg-surface p-4 text-left hover:border-borderStrong active:opacity-60"
                    onClick={() => setOpenBoard(project.id)}
                  >
                    <div className="flex items-center gap-2.5">
                      <span className="w-9 h-9 rounded-lg bg-overlay border border-border grid place-items-center shrink-0 text-lg">
                        {project.icon || project.name.slice(0, 1).toUpperCase()}
                      </span>
                      <div className="min-w-0 flex-1">
                        <h3 className="text-sm font-semibold truncate">{project.name}</h3>
                        <p className="text-[11px] text-content-faint">
                          {count} card{count === 1 ? '' : 's'}
                        </p>
                      </div>
                    </div>
                    {project.description && (
                      <p className="text-xs text-content-muted mt-3 line-clamp-2">
                        {project.description}
                      </p>
                    )}
                  </button>
                );
              })}
            <button
              className="panel bg-surface p-4 text-left hover:border-borderStrong active:opacity-60"
              onClick={() => setOpenBoard(UNFILED)}
            >
              <div className="flex items-center gap-2.5">
                <span className="w-9 h-9 rounded-lg bg-overlay border border-border grid place-items-center shrink-0 text-content-faint">
                  ·
                </span>
                <div className="min-w-0 flex-1">
                  <h3 className="text-sm font-semibold">Unfiled</h3>
                  <p className="text-[11px] text-content-faint">
                    {tasks.filter((task) => task.projectId === null).length} cards
                  </p>
                </div>
              </div>
              <p className="text-xs text-content-muted mt-3">Cards not assigned to a project.</p>
            </button>
          </div>
          {projects.filter((project) => !project.archived).length === 0 && (
            <p className="text-sm text-content-faint mt-4">
              No projects yet. An agent can declare one when it takes on durable work, or create one
              yourself.
            </p>
          )}
          {projects.some((project) => project.archived) && (
            <div className="mt-6">
              <button
                className="text-xs text-content-faint hover:text-content"
                onClick={() => setShowArchived((value) => !value)}
              >
                {showArchived ? 'Hide' : 'Show'} archived (
                {projects.filter((project) => project.archived).length})
              </button>
              {showArchived && (
                <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-3 mt-3">
                  {projects
                    .filter((project) => project.archived)
                    .map((project) => (
                      <button
                        key={project.id}
                        className="panel bg-surface/50 p-4 text-left opacity-70 hover:opacity-100 hover:border-borderStrong active:opacity-60"
                        onClick={() => setOpenBoard(project.id)}
                      >
                        <div className="flex items-center gap-2.5">
                          <span className="w-9 h-9 rounded-lg bg-overlay border border-border grid place-items-center shrink-0 text-lg">
                            {project.icon || project.name.slice(0, 1).toUpperCase()}
                          </span>
                          <div className="min-w-0 flex-1">
                            <h3 className="text-sm font-semibold truncate">{project.name}</h3>
                            <p className="text-[11px] text-content-faint">Archived</p>
                          </div>
                        </div>
                      </button>
                    ))}
                </div>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="flex-1 min-h-0 overflow-auto p-4 space-y-5">
          {boardProjectId ? (
            <>
              <LaneSection
                title="Unassigned"
                tasks={visibleTasks.filter((task) => task.swimlaneId === null)}
                agents={agents}
                onSelect={setSelected}
                onCreate={(status) => setCreating({ status, swimlaneId: null })}
                onDrop={(taskId, status) => void move(taskId, status, null)}
              />
              {projectLanes.map((lane) => (
                <LaneSection
                  key={lane.id}
                  title={lane.name}
                  onEdit={() => setLaneEditor(lane)}
                  tasks={visibleTasks.filter((task) => task.swimlaneId === lane.id)}
                  agents={agents}
                  onSelect={setSelected}
                  onCreate={(status) => setCreating({ status, swimlaneId: lane.id })}
                  onDrop={(taskId, status) => void move(taskId, status, lane.id)}
                />
              ))}
              {projectLanes.length === 0 && (
                <p className="text-xs text-content-faint">
                  No swim lanes yet. Use "Add Swim Lane" to group this project's work.
                </p>
              )}
            </>
          ) : (
            <ColumnBoard
              tasks={visibleTasks}
              agents={agents}
              onSelect={setSelected}
              onCreate={(status) => setCreating({ status, swimlaneId: null })}
              onDrop={(taskId, status) => void move(taskId, status, null)}
            />
          )}
        </div>
      )}

      {(selected || creating) && (
        <TaskModal
          task={selected ?? emptyTask(creating!.status, boardProjectId, creating!.swimlaneId)}
          agents={agents}
          projects={projects.filter((project) => !project.archived)}
          swimlanes={swimlanes}
          busy={busyId === selected?.id}
          onClose={() => {
            setSelected(null);
            setCreating(null);
          }}
          onSave={save}
          onDelete={selected ? remove : undefined}
          onStart={selected ? start : undefined}
          onOpenConversation={selected?.conversationId ? openConversation : undefined}
        />
      )}
      {projectEditor && (
        <ProjectModal
          project={projectEditor}
          existing={projects.some((project) => project.id === projectEditor.id)}
          onClose={() => setProjectEditor(null)}
          onSave={saveProject}
          onDelete={removeProject}
          onArchive={archiveProject}
          onRestore={restoreProject}
        />
      )}
      {laneEditor && (
        <SwimlaneModal
          lane={laneEditor}
          existing={swimlanes.some((lane) => lane.id === laneEditor.id)}
          onClose={() => setLaneEditor(null)}
          onSave={saveLane}
          onDelete={removeLane}
        />
      )}
      {wikiNote && <WikiNoteModal note={wikiNote} onClose={() => setWikiNote(null)} />}
    </div>
  );
}

function LaneSection({
  title,
  tasks,
  agents,
  onSelect,
  onCreate,
  onDrop,
  onEdit
}: {
  title: string;
  tasks: AgentTask[];
  agents: ReturnType<typeof useAgentStore.getState>['agents'];
  onSelect: (task: AgentTask) => void;
  onCreate: (status: TaskStatus) => void;
  onDrop: (taskId: string, status: TaskStatus) => void;
  onEdit?: () => void;
}) {
  return (
    <section>
      <header className="flex items-center gap-2 mb-2">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-content-muted">
          {title}
        </h3>
        <span className="chip !py-0.5">{tasks.length}</span>
        {onEdit && (
          <button className="btn-ghost !p-1" title="Edit swim lane" onClick={onEdit}>
            <EditIcon className="w-3.5 h-3.5" />
          </button>
        )}
      </header>
      <ColumnBoard
        tasks={tasks}
        agents={agents}
        onSelect={onSelect}
        onCreate={onCreate}
        onDrop={onDrop}
      />
    </section>
  );
}

function ColumnBoard({
  tasks,
  agents,
  onSelect,
  onCreate,
  onDrop
}: {
  tasks: AgentTask[];
  agents: ReturnType<typeof useAgentStore.getState>['agents'];
  onSelect: (task: AgentTask) => void;
  onCreate: (status: TaskStatus) => void;
  onDrop: (taskId: string, status: TaskStatus) => void;
}) {
  return (
    <div className="grid grid-cols-4 gap-3 min-w-[980px]">
      {COLUMNS.map((column) => {
        const columnTasks = tasks.filter((task) => task.status === column.id);
        return (
          <section
            key={column.id}
            className="min-w-0 flex flex-col rounded-lg border border-border bg-overlay/35"
            onDragOver={(event) => event.preventDefault()}
            onDrop={(event) => onDrop(event.dataTransfer.getData('taskId'), column.id)}
          >
            <header className="h-10 px-3 flex items-center gap-2 border-b border-border">
              <h4 className="text-[11px] font-semibold uppercase tracking-wider flex-1">
                {column.label}
              </h4>
              <span className="chip !py-0.5">{columnTasks.length}</span>
              <button
                className="btn-ghost !p-1"
                title={`Add to ${column.label}`}
                onClick={() => onCreate(column.id)}
              >
                <PlusIcon className="w-3.5 h-3.5" />
              </button>
            </header>
            <div className="min-h-[88px] p-2 space-y-2">
              {columnTasks.map((task) => {
                const agent = agents.find((candidate) => candidate.id === task.agentId);
                return (
                  <article
                    key={task.id}
                    draggable
                    onDragStart={(event) => event.dataTransfer.setData('taskId', task.id)}
                    onClick={() => onSelect(task)}
                    className="panel bg-surface p-3 cursor-pointer hover:border-borderStrong active:opacity-60"
                  >
                    <div className="flex items-start gap-2">
                      <span
                        className={clsx(
                          'w-2 h-2 rounded-full mt-1.5 shrink-0',
                          PRIORITY_STYLE[task.priority]
                        )}
                      />
                      <h5 className="text-sm font-medium leading-snug flex-1">{task.title}</h5>
                    </div>
                    {task.description && (
                      <p className="text-[11px] text-content-muted mt-2 line-clamp-3">
                        {task.description}
                      </p>
                    )}
                    <div className="mt-3 flex items-center gap-2 text-[10px] text-content-faint">
                      <span className="flex-1 truncate">{agent?.name ?? 'Unassigned'}</span>
                      {task.currentRunId && (
                        <span className="text-neon animate-pulseGlow">Working</span>
                      )}
                      {task.lastError && <span className="text-red-300">Needs attention</span>}
                    </div>
                  </article>
                );
              })}
            </div>
          </section>
        );
      })}
    </div>
  );
}

function TaskModal({
  task,
  agents,
  projects,
  swimlanes,
  busy,
  onClose,
  onSave,
  onDelete,
  onStart,
  onOpenConversation
}: {
  task: AgentTask;
  agents: ReturnType<typeof useAgentStore.getState>['agents'];
  projects: Project[];
  swimlanes: Swimlane[];
  busy: boolean;
  onClose: () => void;
  onSave: (task: AgentTask) => Promise<void>;
  onDelete?: (id: string) => Promise<void>;
  onStart?: (task: AgentTask) => Promise<void>;
  onOpenConversation?: (task: AgentTask) => void;
}) {
  const [draft, setDraft] = useState(task);
  return (
    <Modal
      title={onDelete ? 'Task details' : 'New task'}
      onClose={onClose}
      footer={
        <div className="flex items-center gap-2 w-full">
          {onDelete && (
            <button
              className="btn-danger !px-2.5"
              title="Delete task"
              onClick={() => void onDelete(task.id)}
            >
              <TrashIcon className="w-4 h-4" />
            </button>
          )}
          {onOpenConversation && (
            <button className="btn-outline" onClick={() => onOpenConversation(task)}>
              Open conversation
            </button>
          )}
          <div className="flex-1" />
          {onStart && draft.agentId && draft.status !== 'done' && (
            <button
              className="btn-outline"
              disabled={busy || Boolean(draft.currentRunId)}
              onClick={() => void onStart(draft)}
            >
              {busy || draft.currentRunId
                ? 'Working…'
                : draft.lastError
                  ? 'Retry work'
                  : 'Run task'}
            </button>
          )}
          <button
            className="btn-primary"
            disabled={!draft.title.trim()}
            onClick={() => void onSave(draft)}
          >
            Save
          </button>
        </div>
      }
    >
      <div className="space-y-4">
        <div>
          <label className="label">Title</label>
          <input
            className="field"
            autoFocus
            value={draft.title}
            onChange={(event) => setDraft({ ...draft, title: event.target.value })}
          />
        </div>
        <div>
          <label className="label">Description</label>
          <textarea
            className="field min-h-32"
            value={draft.description}
            onChange={(event) => setDraft({ ...draft, description: event.target.value })}
          />
        </div>
        <div className="grid grid-cols-3 gap-3">
          <div>
            <label className="label">Status</label>
            <select
              className="field cursor-pointer"
              value={draft.status}
              onChange={(event) => setDraft({ ...draft, status: event.target.value as TaskStatus })}
            >
              {COLUMNS.map((column) => (
                <option key={column.id} value={column.id}>
                  {column.label}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="label">Priority</label>
            <select
              className="field cursor-pointer"
              value={draft.priority}
              onChange={(event) =>
                setDraft({ ...draft, priority: event.target.value as TaskPriority })
              }
            >
              {(['low', 'medium', 'high', 'urgent'] as const).map((priority) => (
                <option key={priority} value={priority}>
                  {priority}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="label">Agent</label>
            <select
              className="field cursor-pointer"
              value={draft.agentId ?? ''}
              onChange={(event) => setDraft({ ...draft, agentId: event.target.value || null })}
            >
              <option value="">Unassigned</option>
              {agents.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div>
          <label className="label">Project</label>
          <select
            className="field cursor-pointer"
            value={draft.projectId ?? ''}
            onChange={(event) =>
              setDraft({ ...draft, projectId: event.target.value || null, swimlaneId: null })
            }
          >
            <option value="">Unfiled</option>
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        </div>
        {draft.projectId && (
          <div>
            <label className="label">Swim lane</label>
            <select
              className="field cursor-pointer"
              value={draft.swimlaneId ?? ''}
              onChange={(event) => setDraft({ ...draft, swimlaneId: event.target.value || null })}
            >
              <option value="">Unassigned</option>
              {swimlanes
                .filter((lane) => lane.projectId === draft.projectId)
                .map((lane) => (
                  <option key={lane.id} value={lane.id}>
                    {lane.name}
                  </option>
                ))}
            </select>
          </div>
        )}
        {draft.lastError && (
          <div className="text-xs text-red-300 bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2">
            {draft.lastError}
          </div>
        )}
      </div>
    </Modal>
  );
}

function ProjectModal({
  project,
  existing,
  onClose,
  onSave,
  onDelete,
  onArchive,
  onRestore
}: {
  project: Project;
  existing: boolean;
  onClose: () => void;
  onSave: (project: Project) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onArchive: (project: Project, form: ArchiveDetails, prepareWiki: boolean) => Promise<void>;
  onRestore: (project: Project) => Promise<void>;
}) {
  const [draft, setDraft] = useState(project);
  const [archiving, setArchiving] = useState(false);
  const [archiveForm, setArchiveForm] = useState<ArchiveDetails>({
    outcome: '',
    customers: '',
    details: ''
  });
  const [prepareWiki, setPrepareWiki] = useState(true);

  if (archiving) {
    return (
      <Modal
        title="Archive project"
        onClose={onClose}
        footer={
          <div className="flex items-center gap-2 w-full">
            <button className="btn-outline" onClick={() => setArchiving(false)}>
              Back
            </button>
            <div className="flex-1" />
            <button
              className="btn-primary"
              onClick={() => void onArchive(project, archiveForm, prepareWiki)}
            >
              Archive project
            </button>
          </div>
        }
      >
        <div className="space-y-4">
          <p className="text-xs text-content-muted">
            Archiving hides "{project.name}" from the board. Its cards and swim lanes are kept.
          </p>
          <div>
            <label className="label">Key outcome</label>
            <textarea
              className="field min-h-20"
              autoFocus
              value={archiveForm.outcome}
              onChange={(event) => setArchiveForm({ ...archiveForm, outcome: event.target.value })}
              placeholder="What did this project ship or accomplish?"
            />
          </div>
          <div>
            <label className="label">Customers / users</label>
            <input
              className="field"
              value={archiveForm.customers}
              onChange={(event) =>
                setArchiveForm({ ...archiveForm, customers: event.target.value })
              }
              placeholder="Who used or benefited from this?"
            />
          </div>
          <div>
            <label className="label">Other important details</label>
            <textarea
              className="field min-h-20"
              value={archiveForm.details}
              onChange={(event) => setArchiveForm({ ...archiveForm, details: event.target.value })}
            />
          </div>
          <label className="flex items-center gap-2 text-xs text-content-muted">
            <input
              type="checkbox"
              checked={prepareWiki}
              onChange={(event) => setPrepareWiki(event.target.checked)}
            />
            Prepare a page for my LLM-Wiki (dates, outcome, customers, and details).
          </label>
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      title={existing ? 'Project details' : 'New project'}
      onClose={onClose}
      footer={
        <div className="flex items-center gap-2 w-full">
          {existing && (
            <button
              className="btn-danger !px-2.5"
              title="Delete project"
              onClick={() => void onDelete(project.id)}
            >
              <TrashIcon className="w-4 h-4" />
            </button>
          )}
          {existing &&
            (project.archived ? (
              <button className="btn-outline" onClick={() => void onRestore(project)}>
                Restore
              </button>
            ) : (
              <button className="btn-outline" onClick={() => setArchiving(true)}>
                Archive project
              </button>
            ))}
          <div className="flex-1" />
          <button
            className="btn-primary"
            disabled={!draft.name.trim()}
            onClick={() => void onSave(draft)}
          >
            Save
          </button>
        </div>
      }
    >
      <div className="space-y-4">
        <div className="grid grid-cols-[72px_1fr] gap-3">
          <div>
            <label className="label">Icon</label>
            <input
              className="field text-center"
              maxLength={8}
              value={draft.icon ?? ''}
              onChange={(event) => setDraft({ ...draft, icon: event.target.value || null })}
              placeholder="◆"
            />
          </div>
          <div>
            <label className="label">Name</label>
            <input
              className="field"
              autoFocus
              value={draft.name}
              onChange={(event) => setDraft({ ...draft, name: event.target.value })}
            />
          </div>
        </div>
        <div>
          <label className="label">Description</label>
          <textarea
            className="field min-h-24"
            value={draft.description}
            onChange={(event) => setDraft({ ...draft, description: event.target.value })}
          />
        </div>
        {existing && (
          <p className="text-[11px] text-content-faint">
            Deleting this project keeps its cards in Unfiled.
          </p>
        )}
      </div>
    </Modal>
  );
}

function SwimlaneModal({
  lane,
  existing,
  onClose,
  onSave,
  onDelete
}: {
  lane: Swimlane;
  existing: boolean;
  onClose: () => void;
  onSave: (lane: Swimlane) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
}) {
  const [draft, setDraft] = useState(lane);
  return (
    <Modal
      title={existing ? 'Swim lane details' : 'New swim lane'}
      onClose={onClose}
      footer={
        <div className="flex items-center gap-2 w-full">
          {existing && (
            <button
              className="btn-danger !px-2.5"
              title="Delete swim lane"
              onClick={() => void onDelete(lane.id)}
            >
              <TrashIcon className="w-4 h-4" />
            </button>
          )}
          <div className="flex-1" />
          <button
            className="btn-primary"
            disabled={!draft.name.trim()}
            onClick={() => void onSave(draft)}
          >
            Save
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
          />
        </div>
        {existing && (
          <p className="text-[11px] text-content-faint">
            Deleting this swim lane keeps its cards, moved to Unassigned.
          </p>
        )}
      </div>
    </Modal>
  );
}

function WikiNoteModal({
  note,
  onClose
}: {
  note: { text: string; vaultPath: string | null };
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(note.text);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return (
    <Modal
      title="Add to LLM-Wiki"
      onClose={onClose}
      footer={
        <div className="flex items-center gap-2 w-full">
          <div className="flex-1" />
          <button className="btn-outline" onClick={() => void copy()}>
            {copied ? 'Copied' : 'Copy to clipboard'}
          </button>
          <button className="btn-primary" onClick={onClose}>
            Done
          </button>
        </div>
      }
    >
      <div className="space-y-3">
        <p className="text-xs text-content-muted">
          Agent Control Panel doesn't write to your llm-wiki. Paste this page into{' '}
          {note.vaultPath ? (
            <code className="text-[11px]">{note.vaultPath}/entities/priorities/company/</code>
          ) : (
            'your vault'
          )}
          , then add it to <code className="text-[11px]">index.md</code> and log the change in{' '}
          <code className="text-[11px]">log.md</code>.
        </p>
        <textarea
          readOnly
          className="field font-mono text-xs min-h-64"
          value={note.text}
          onClick={(event) => (event.target as HTMLTextAreaElement).select()}
        />
      </div>
    </Modal>
  );
}
