import { randomUUID } from 'crypto';
import type {
  AgentTask,
  McpToolCallResult,
  McpToolDescriptor,
  Project,
  TaskPriority,
  TaskStatus
} from '@shared/types';

/**
 * Built-in project tracking tools, advertised to models as a virtual MCP server so they ride
 * the existing `<mcp-call>` envelope instead of needing a second tool protocol.
 */
export const PROJECT_SERVER_ID = 'projects';
const SERVER_LABEL = 'Projects (built-in)';

/** Agents must hold this tool id for the pack to be offered or callable. */
export const PROJECT_TOOL_ID = 'projects';

const STATUSES: TaskStatus[] = ['backlog', 'in-progress', 'review', 'done'];
const PRIORITIES: TaskPriority[] = ['low', 'medium', 'high', 'urgent'];
const MAX_RESULT_ITEMS = 200;

export interface ProjectToolStore {
  listProjects(): Promise<Project[]>;
  getProject(id: string): Promise<Project | undefined>;
  saveProject(project: Project): Promise<Project[]>;
  listTasks(): Promise<AgentTask[]>;
  getTask(id: string): Promise<AgentTask | undefined>;
  saveTask(task: AgentTask): Promise<AgentTask[]>;
  moveTask(
    id: string,
    target: { status: TaskStatus; projectId?: string | null }
  ): Promise<AgentTask[]>;
}

function tool(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[],
  readOnlyHint: boolean
): McpToolDescriptor {
  return {
    serverId: PROJECT_SERVER_ID,
    serverLabel: SERVER_LABEL,
    name,
    description,
    readOnlyHint,
    inputSchema: { type: 'object', properties, required, additionalProperties: false }
  };
}

const STATUS_DOC = `Card column. One of: ${STATUSES.join(', ')}.`;
const PRIORITY_DOC = `One of: ${PRIORITIES.join(', ')}. Defaults to medium.`;

export function describeProjectTools(): McpToolDescriptor[] {
  return [
    tool(
      'projects.list',
      'List every project board with its id, name, and repo label.',
      {},
      [],
      true
    ),
    tool(
      'projects.create',
      'Create a project board. Returns the new project id.',
      {
        name: { type: 'string', description: 'Project name, e.g. "Mobile App".' },
        description: { type: 'string', description: 'One-line summary of the project.' },
        repo: { type: 'string', description: 'Optional repo label, e.g. "acme-tech/mobile-app".' },
        icon: { type: 'string', description: 'Optional single emoji for the swimlane.' }
      },
      ['name'],
      false
    ),
    tool(
      'cards.list',
      'List cards, newest column order first. Optionally filter to one project or status.',
      {
        projectId: { type: 'string', description: 'Only cards on this project.' },
        status: { type: 'string', enum: STATUSES, description: STATUS_DOC }
      },
      [],
      true
    ),
    tool(
      'cards.create',
      'Create a card on a project board. Returns the new card id.',
      {
        title: { type: 'string', description: 'Short card title.' },
        projectId: { type: 'string', description: 'Project to file the card under.' },
        description: { type: 'string', description: 'Optional detail.' },
        status: { type: 'string', enum: STATUSES, description: STATUS_DOC },
        priority: { type: 'string', enum: PRIORITIES, description: PRIORITY_DOC }
      },
      ['title'],
      false
    ),
    tool(
      'cards.move',
      'Move a card to another column, and optionally to another project.',
      {
        id: { type: 'string', description: 'Card id.' },
        status: { type: 'string', enum: STATUSES, description: STATUS_DOC },
        projectId: { type: 'string', description: 'Optional new project for the card.' }
      },
      ['id', 'status'],
      false
    ),
    tool(
      'cards.update',
      'Update a card title, description, or priority. Omitted fields are left unchanged.',
      {
        id: { type: 'string', description: 'Card id.' },
        title: { type: 'string' },
        description: { type: 'string' },
        priority: { type: 'string', enum: PRIORITIES, description: PRIORITY_DOC }
      },
      ['id'],
      false
    )
  ];
}

/** True for the read-only tools, which skip the approval prompt like MCP `readOnlyHint` does. */
export function isProjectToolReadOnly(name: string): boolean {
  return describeProjectTools().some((item) => item.name === name && item.readOnlyHint === true);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function ok(payload: unknown): McpToolCallResult {
  return { ok: true, content: JSON.stringify(payload) };
}

function fail(message: string): McpToolCallResult {
  return { ok: false, content: message };
}

function cardView(task: AgentTask): Record<string, unknown> {
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    priority: task.priority,
    projectId: task.projectId
  };
}

export async function callProjectTool(
  store: ProjectToolStore,
  name: string,
  args: Record<string, unknown>
): Promise<McpToolCallResult> {
  const now = Date.now();

  switch (name) {
    case 'projects.list': {
      const projects = await store.listProjects();
      return ok(
        projects
          .slice(0, MAX_RESULT_ITEMS)
          .map((project) => ({ id: project.id, name: project.name, repo: project.repo }))
      );
    }

    case 'projects.create': {
      const projectName = text(args.name);
      if (!projectName) return fail('A project name is required.');
      const project: Project = {
        id: randomUUID(),
        name: projectName.slice(0, 240),
        description: text(args.description)?.slice(0, 10_000) ?? '',
        repo: text(args.repo)?.slice(0, 240) ?? null,
        icon: text(args.icon)?.slice(0, 16) ?? null,
        color: null,
        archived: false,
        sortOrder: Number.NaN,
        createdAt: now,
        updatedAt: now
      };
      await store.saveProject(project);
      return ok({ id: project.id, name: project.name });
    }

    case 'cards.list': {
      const projectId = text(args.projectId);
      const status = text(args.status);
      if (status && !STATUSES.includes(status as TaskStatus))
        return fail(`Invalid status "${status}".`);
      const tasks = (await store.listTasks()).filter(
        (task) =>
          (!projectId || task.projectId === projectId) && (!status || task.status === status)
      );
      return ok(tasks.slice(0, MAX_RESULT_ITEMS).map(cardView));
    }

    case 'cards.create': {
      const title = text(args.title);
      if (!title) return fail('A card title is required.');
      const status = (text(args.status) ?? 'backlog') as TaskStatus;
      if (!STATUSES.includes(status)) return fail(`Invalid status "${status}".`);
      const priority = (text(args.priority) ?? 'medium') as TaskPriority;
      if (!PRIORITIES.includes(priority)) return fail(`Invalid priority "${priority}".`);
      const projectId = text(args.projectId) ?? null;
      if (projectId && !(await store.getProject(projectId))) {
        return fail(`No project with id "${projectId}". Call projects.list first.`);
      }
      const task: AgentTask = {
        id: randomUUID(),
        title: title.slice(0, 240),
        description: text(args.description)?.slice(0, 100_000) ?? '',
        status,
        priority,
        projectId,
        swimlaneId: null,
        agentId: null,
        conversationId: null,
        currentRunId: null,
        lastError: null,
        sortOrder: Number.NaN,
        createdAt: now,
        updatedAt: now
      };
      await store.saveTask(task);
      return ok(cardView(task));
    }

    case 'cards.move': {
      const id = text(args.id);
      if (!id) return fail('A card id is required.');
      const status = text(args.status) as TaskStatus | undefined;
      if (!status || !STATUSES.includes(status)) return fail(`Invalid status "${args.status}".`);
      if (!(await store.getTask(id))) return fail(`No card with id "${id}".`);
      const projectId = text(args.projectId);
      if (projectId && !(await store.getProject(projectId))) {
        return fail(`No project with id "${projectId}".`);
      }
      await store.moveTask(id, projectId ? { status, projectId } : { status });
      const moved = await store.getTask(id);
      return ok(moved ? cardView(moved) : { id, status });
    }

    case 'cards.update': {
      const id = text(args.id);
      if (!id) return fail('A card id is required.');
      const task = await store.getTask(id);
      if (!task) return fail(`No card with id "${id}".`);
      const priority = text(args.priority) as TaskPriority | undefined;
      if (priority && !PRIORITIES.includes(priority))
        return fail(`Invalid priority "${priority}".`);
      const title = text(args.title);
      const description = typeof args.description === 'string' ? args.description : undefined;
      const updated: AgentTask = {
        ...task,
        title: title?.slice(0, 240) ?? task.title,
        description: description?.slice(0, 100_000) ?? task.description,
        priority: priority ?? task.priority,
        updatedAt: now
      };
      await store.saveTask(updated);
      return ok(cardView(updated));
    }

    default:
      return fail(`Unknown project tool "${name}".`);
  }
}
