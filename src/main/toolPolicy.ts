import { createHash, randomUUID } from 'crypto';
import type {
  AgentConfig,
  Approval,
  ApprovalScope,
  ToolAction,
  ToolActionRequest
} from '@shared/types';
import { redact } from './mcpService';

const SENSITIVE_KEY = /token|secret|password|api[-_]?key|authorization|cookie/i;

/** How long a pending approval stays decidable before it expires on its own. */
export const APPROVAL_TTL_MS = 15 * 60_000;

export interface ToolPolicyDeps {
  getAgent: (id: string) => Promise<AgentConfig | undefined>;
  saveAction: (action: ToolAction) => Promise<unknown>;
  getApproval: (id: string) => Promise<Approval | undefined>;
  saveApproval: (approval: Approval) => Promise<unknown>;
  createId?: () => string;
  now?: () => number;
}

/**
 * Redact the audit copy of the arguments twice over: by KEY, because a field named
 * `apiKey` is a credential whatever it holds, and by VALUE, because a token pasted into an
 * innocuously named field is still a token.
 */
function sanitize(value: unknown): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(sanitize);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, item]) => [
      key,
      SENSITIVE_KEY.test(key) ? '[REDACTED]' : sanitize(item)
    ])
  );
}

/** Stable identity of a call, used to bind an approval to exactly the call it decided. */
function scopeOf(action: ToolAction): ApprovalScope {
  return {
    agentId: action.agentId,
    toolId: action.toolId,
    target: action.target ?? action.toolId,
    argumentsDigest: action.argumentsDigest,
    runId: action.runId
  };
}

function sameScope(a: ApprovalScope | undefined, b: ApprovalScope): boolean {
  return Boolean(
    a &&
      a.agentId === b.agentId &&
      a.toolId === b.toolId &&
      a.target === b.target &&
      a.argumentsDigest === b.argumentsDigest &&
      a.runId === b.runId
  );
}

export type ApprovalRedemption = { ok: true; approval: Approval } | { ok: false; reason: string };

export class ToolPolicyBroker {
  private readonly createId: () => string;
  private readonly now: () => number;
  /** Resolvers waiting on a human decision, keyed by approval id. */
  private readonly waiters = new Map<string, Set<(approval: Approval) => void>>();
  /** Approvals already spent. An approval authorizes exactly one execution. */
  private readonly redeemed = new Set<string>();

  constructor(private readonly deps: ToolPolicyDeps) {
    this.createId = deps.createId ?? randomUUID;
    this.now = deps.now ?? Date.now;
  }

  async authorize(
    request: ToolActionRequest
  ): Promise<{ action: ToolAction; approval?: Approval }> {
    const agent = await this.deps.getAgent(request.agentId);
    if (!agent) throw new Error('Agent not found.');
    const now = this.now();
    const sanitizedArguments = sanitize(request.arguments) as Record<string, unknown>;
    const action: ToolAction = {
      id: this.createId(),
      runId: request.runId ?? null,
      agentId: agent.id,
      toolId: request.toolId,
      target: request.target ?? null,
      argumentsDigest: createHash('sha256').update(JSON.stringify(request.arguments)).digest('hex'),
      sanitizedArguments,
      sideEffect: request.sideEffect,
      status: 'denied',
      approvalId: null,
      error: null,
      resultSummary: null,
      createdAt: now,
      updatedAt: now
    };

    if (!agent.tools.includes(request.toolId)) {
      action.error = 'Tool is not granted to this agent.';
      await this.deps.saveAction(action);
      return { action };
    }
    // A proven read-only classification is the only thing that skips the gate. `requireApproval`
    // lets an execution path insist on the gate even for an autonomous agent, so autonomy alone
    // never authorizes a side effect it cannot prove is safe.
    const gated =
      request.sideEffect !== 'none' &&
      (request.requireApproval === true || agent.autonomy !== 'autonomous');
    if (!gated) {
      action.status = 'approved';
      await this.deps.saveAction(action);
      return { action };
    }

    const approval: Approval = {
      id: this.createId(),
      actionId: action.id,
      agentId: agent.id,
      status: 'pending',
      reason:
        agent.autonomy === 'draft'
          ? 'Draft-mode agents require explicit approval for side effects.'
          : agent.autonomy === 'assist'
            ? 'Assist-mode agents require approval before side effects.'
            : 'This tool is not proven read-only, so each call needs explicit approval.',
      expiresAt: now + APPROVAL_TTL_MS,
      decidedAt: null,
      createdAt: now,
      scope: scopeOf(action)
    };
    action.status = 'awaiting-approval';
    action.approvalId = approval.id;
    await this.deps.saveApproval(approval);
    await this.deps.saveAction(action);
    return { action, approval };
  }

  async decide(approvalId: string, approved: boolean): Promise<Approval> {
    const approval = await this.deps.getApproval(approvalId);
    if (!approval) throw new Error('Approval not found.');
    if (approval.status !== 'pending') throw new Error('Approval has already been decided.');
    const now = this.now();
    const updated: Approval = {
      ...approval,
      status: now > approval.expiresAt ? 'expired' : approved ? 'approved' : 'rejected',
      decidedAt: now
    };
    await this.deps.saveApproval(updated);
    this.notify(updated);
    return updated;
  }

  private notify(approval: Approval): void {
    const waiting = this.waiters.get(approval.id);
    if (!waiting) return;
    this.waiters.delete(approval.id);
    for (const resolve of waiting) resolve(approval);
  }

  /**
   * Block until a pending approval is decided, the run is cancelled, or the approval's own
   * deadline passes. A run waiting on a human never proceeds on a timeout: the only
   * non-approved outcome is a refusal.
   */
  awaitDecision(approvalId: string, signal?: AbortSignal): Promise<Approval> {
    return new Promise<Approval>((resolve, reject) => {
      void (async () => {
        const current = await this.deps.getApproval(approvalId).catch(() => undefined);
        if (!current) {
          reject(new Error('Approval not found.'));
          return;
        }
        if (current.status !== 'pending') {
          resolve(current);
          return;
        }
        if (signal?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }

        let settled = false;
        const finish = (fn: () => void): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          this.waiters.get(approvalId)?.delete(onDecision);
          fn();
        };
        const onDecision = (approval: Approval): void => finish(() => resolve(approval));
        const onAbort = (): void => finish(() => reject(new DOMException('Aborted', 'AbortError')));
        const timer = setTimeout(
          () => finish(() => resolve({ ...current, status: 'expired', decidedAt: this.now() })),
          Math.max(0, current.expiresAt - this.now())
        );
        timer.unref?.();

        const waiting = this.waiters.get(approvalId) ?? new Set<(a: Approval) => void>();
        waiting.add(onDecision);
        this.waiters.set(approvalId, waiting);
        signal?.addEventListener('abort', onAbort, { once: true });

        // Re-read after registering so a decision made during the await above is not missed.
        const latest = await this.deps.getApproval(approvalId).catch(() => undefined);
        if (latest && latest.status !== 'pending') onDecision(latest);
      })();
    });
  }

  /**
   * Spend a decided approval on exactly one action.
   *
   * Every check here exists to stop an approval being reused. A decision the user made for
   * one call must not authorize a different tool, a different server, different arguments,
   * a different run, a different agent, or a second execution of the same call.
   */
  async redeem(approvalId: string, action: ToolAction): Promise<ApprovalRedemption> {
    const approval = await this.deps.getApproval(approvalId);
    if (!approval) return { ok: false, reason: 'Approval not found.' };
    if (approval.actionId !== action.id) {
      return { ok: false, reason: 'This approval was issued for a different tool action.' };
    }
    if (!sameScope(approval.scope, scopeOf(action))) {
      return {
        ok: false,
        reason: 'This approval does not match the tool, server, arguments, or run being executed.'
      };
    }
    if (approval.status !== 'approved') {
      return { ok: false, reason: `Approval is ${approval.status}, not approved.` };
    }
    if (this.now() > approval.expiresAt) {
      await this.deps.saveApproval({ ...approval, status: 'expired' });
      return { ok: false, reason: 'Approval expired before the call was executed.' };
    }
    if (this.redeemed.has(approval.id)) {
      return { ok: false, reason: 'Approval has already been used; approvals are single-use.' };
    }
    this.redeemed.add(approval.id);
    return { ok: true, approval };
  }
}
