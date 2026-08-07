import { describe, expect, it, vi } from 'vitest';
import type { AgentConfig, Approval, ToolAction } from '@shared/types';
import { APPROVAL_TTL_MS, ToolPolicyBroker } from './toolPolicy';

function agent(autonomy: AgentConfig['autonomy'], tools = ['http']): AgentConfig {
  return {
    id: 'agent',
    name: 'Agent',
    title: 'Specialist',
    role: 'specialist',
    reportsTo: 'root',
    connectionId: null,
    model: null,
    soul: '',
    tools,
    skills: [],
    autonomy,
    delegatesTo: [],
    createdAt: 1,
    updatedAt: 1
  };
}

describe('ToolPolicyBroker', () => {
  it('denies ungranted tools and redacts sensitive arguments', async () => {
    const actions: ToolAction[] = [];
    const broker = new ToolPolicyBroker({
      getAgent: async () => agent('autonomous', []),
      saveAction: async (action) => {
        actions.push(action);
      },
      getApproval: async () => undefined,
      saveApproval: async () => undefined,
      createId: () => 'action',
      now: () => 1
    });
    const { action } = await broker.authorize({
      agentId: 'agent',
      toolId: 'http',
      sideEffect: 'external',
      arguments: { url: 'https://example.com', apiKey: 'secret' }
    });
    expect(action).toMatchObject({
      status: 'denied',
      sanitizedArguments: { url: 'https://example.com', apiKey: '[REDACTED]' }
    });
    expect(JSON.stringify(actions)).not.toContain('secret');
  });

  it('auto-approves read-only or granted autonomous actions', async () => {
    const saveAction = vi.fn();
    const broker = new ToolPolicyBroker({
      getAgent: async () => agent('autonomous'),
      saveAction,
      getApproval: async () => undefined,
      saveApproval: async () => undefined
    });
    expect(
      (
        await broker.authorize({
          agentId: 'agent',
          toolId: 'http',
          sideEffect: 'external',
          arguments: {}
        })
      ).action.status
    ).toBe('approved');
    const draftBroker = new ToolPolicyBroker({
      getAgent: async () => agent('draft'),
      saveAction,
      getApproval: async () => undefined,
      saveApproval: async () => undefined
    });
    expect(
      (
        await draftBroker.authorize({
          agentId: 'agent',
          toolId: 'http',
          sideEffect: 'none',
          arguments: {}
        })
      ).action.status
    ).toBe('approved');
  });

  it('creates and decides approvals for draft and assist side effects', async () => {
    let approval: Approval | undefined;
    const broker = new ToolPolicyBroker({
      getAgent: async () => agent('assist'),
      saveAction: async () => undefined,
      getApproval: async () => approval,
      saveApproval: async (value) => {
        approval = value;
      },
      createId: vi.fn().mockReturnValueOnce('action').mockReturnValueOnce('approval'),
      now: () => 100
    });
    const result = await broker.authorize({
      agentId: 'agent',
      toolId: 'http',
      sideEffect: 'external',
      arguments: {}
    });
    expect(result.action).toMatchObject({ status: 'awaiting-approval', approvalId: 'approval' });
    expect(await broker.decide('approval', true)).toMatchObject({
      status: 'approved',
      decidedAt: 100
    });
  });

  /**
   * US-1403. An approval is a single decision about a single call. These tests pin the gate
   * itself: what forces it open, and every way a decision must refuse to be replayed.
   */
  describe('approval gate (US-1403)', () => {
    /** Broker over an in-memory ledger, so redemption reads the same records it wrote. */
    function harness(over: { autonomy?: AgentConfig['autonomy']; now?: () => number } = {}) {
      const actions: ToolAction[] = [];
      const approvals = new Map<string, Approval>();
      let seq = 0;
      const broker = new ToolPolicyBroker({
        getAgent: async () => agent(over.autonomy ?? 'autonomous', ['mcp']),
        saveAction: async (action) => {
          actions.push(action);
        },
        getApproval: async (id) => approvals.get(id),
        saveApproval: async (approval) => {
          approvals.set(approval.id, approval);
        },
        createId: () => `id-${(seq += 1)}`,
        now: over.now ?? (() => 1_000)
      });
      const request = (extra: Record<string, unknown> = {}) =>
        broker.authorize({
          agentId: 'agent',
          runId: 'run-1',
          toolId: 'mcp',
          target: 'server-1::send_mail',
          sideEffect: 'external',
          arguments: { to: 'sarah@example.com' },
          requireApproval: true,
          ...extra
        });
      return { broker, actions, approvals, request };
    }

    it('gates a tool that is not proven read-only even for an autonomous agent', async () => {
      const { request } = harness();

      const gated = await request();
      expect(gated.action.status).toBe('awaiting-approval');
      expect(gated.approval?.reason).toMatch(/not proven read-only/i);
      expect(gated.approval?.scope).toEqual({
        agentId: 'agent',
        toolId: 'mcp',
        target: 'server-1::send_mail',
        argumentsDigest: gated.action.argumentsDigest,
        runId: 'run-1'
      });

      // Proven read-only is the only thing that skips the gate.
      const readOnly = await request({ sideEffect: 'none', requireApproval: false });
      expect(readOnly.action.status).toBe('approved');
      expect(readOnly.approval).toBeUndefined();
    });

    it('spends an approval exactly once', async () => {
      const { broker, request } = harness();
      const { action, approval } = await request();
      await broker.decide(approval!.id, true);

      expect(await broker.redeem(approval!.id, action)).toMatchObject({ ok: true });
      expect(await broker.redeem(approval!.id, action)).toEqual({
        ok: false,
        reason: 'Approval has already been used; approvals are single-use.'
      });
    });

    it.each([
      ['a different tool', { toolId: 'http' }],
      ['a different server or tool target', { target: 'server-2::send_mail' }],
      ['materially different arguments', { argumentsDigest: 'tampered-digest' }],
      ['a different run', { runId: 'run-2' }],
      ['a different agent', { agentId: 'other-agent' }]
    ])('refuses to redeem an approval for %s', async (_label, tamper) => {
      const { broker, request } = harness();
      const { action, approval } = await request();
      await broker.decide(approval!.id, true);

      const replayed = await broker.redeem(approval!.id, { ...action, ...tamper } as ToolAction);

      expect(replayed).toEqual({
        ok: false,
        reason:
          'This approval does not match the tool, server, arguments, or run being executed.'
      });
      // The untampered call still redeems, so the refusal is about the mismatch alone.
      expect(await broker.redeem(approval!.id, action)).toMatchObject({ ok: true });
    });

    it('refuses to redeem an approval issued for another action', async () => {
      const { broker, request } = harness();
      const first = await request();
      const second = await request();
      await broker.decide(first.approval!.id, true);

      expect(await broker.redeem(first.approval!.id, second.action)).toEqual({
        ok: false,
        reason: 'This approval was issued for a different tool action.'
      });
    });

    it.each([false, undefined])('refuses to redeem a %s decision', async (approved) => {
      const { broker, request } = harness();
      const { action, approval } = await request();
      if (approved === false) await broker.decide(approval!.id, false);

      const redemption = await broker.redeem(approval!.id, action);

      expect(redemption).toEqual({
        ok: false,
        reason: `Approval is ${approved === false ? 'rejected' : 'pending'}, not approved.`
      });
    });

    it('refuses to redeem after the approval deadline and records the expiry', async () => {
      let now = 1_000;
      const { broker, approvals, request } = harness({ now: () => now });
      const { action, approval } = await request();
      await broker.decide(approval!.id, true);

      now = approval!.expiresAt + 1;
      expect(await broker.redeem(approval!.id, action)).toEqual({
        ok: false,
        reason: 'Approval expired before the call was executed.'
      });
      expect(approvals.get(approval!.id)?.status).toBe('expired');
    });

    it('refuses to redeem an unscoped approval written before scoping existed', async () => {
      const { broker, approvals, request } = harness();
      const { action, approval } = await request();
      await broker.decide(approval!.id, true);
      const legacy = approvals.get(approval!.id)!;
      approvals.set(legacy.id, { ...legacy, scope: undefined });

      expect(await broker.redeem(approval!.id, action)).toMatchObject({ ok: false });
    });

    it('treats a decision on an already-decided approval as an error', async () => {
      const { broker, request } = harness();
      const { approval } = await request();
      await broker.decide(approval!.id, true);

      await expect(broker.decide(approval!.id, false)).rejects.toThrow(/already been decided/i);
      await expect(broker.decide('no-such-approval', true)).rejects.toThrow(/not found/i);
    });
  });

  describe('awaitDecision (US-1403)', () => {
    function waiting(now: () => number) {
      const approvals = new Map<string, Approval>();
      const broker = new ToolPolicyBroker({
        getAgent: async () => agent('draft', ['mcp']),
        saveAction: async () => undefined,
        getApproval: async (id) => approvals.get(id),
        saveApproval: async (approval) => {
          approvals.set(approval.id, approval);
        },
        now
      });
      return { broker, approvals };
    }

    it('resolves with the human decision', async () => {
      const { broker } = waiting(() => Date.now());
      const { approval } = await broker.authorize({
        agentId: 'agent',
        toolId: 'mcp',
        sideEffect: 'external',
        arguments: {}
      });
      const pending = broker.awaitDecision(approval!.id);
      await broker.decide(approval!.id, true);

      expect(await pending).toMatchObject({ status: 'approved' });
    });

    it('rejects when the run is cancelled instead of proceeding unapproved', async () => {
      const { broker } = waiting(() => Date.now());
      const { approval } = await broker.authorize({
        agentId: 'agent',
        toolId: 'mcp',
        sideEffect: 'external',
        arguments: {}
      });
      const controller = new AbortController();
      const pending = broker.awaitDecision(approval!.id, controller.signal);
      controller.abort();

      await expect(pending).rejects.toThrow(/abort/i);
    });

    it('expires rather than defaulting to approved when nobody decides', async () => {
      vi.useFakeTimers();
      try {
        const { broker } = waiting(() => Date.now());
        const { approval } = await broker.authorize({
          agentId: 'agent',
          toolId: 'mcp',
          sideEffect: 'external',
          arguments: {}
        });
        const pending = broker.awaitDecision(approval!.id);
        await vi.advanceTimersByTimeAsync(APPROVAL_TTL_MS + 1);

        expect(await pending).toMatchObject({ status: 'expired' });
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
