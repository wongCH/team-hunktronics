import { useEffect, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import type { AgentConfig, ConnectionConfig, ModelInfo, VaultStatus } from '@shared/types';
import { ONBOARDING_STEPS, PROVIDER_META, type OnboardingStep } from '@shared/types';
import { useAppStore } from '@/store/useAppStore';
import { useAgentStore } from '@/store/useAgentStore';
import { LlmWikiSetup } from './LlmWikiSetup';
import { ConnectionsManager } from './ConnectionsManager';
import { CheckIcon } from './icons';

/** What the wizard has actually achieved, independent of which panel is on screen. */
export interface OnboardingProgress {
  vaultReady: boolean;
  modelReady: boolean;
  orchestratorReady: boolean;
}

/**
 * The step to open on. Setup is resumable: a user who quit after connecting a model comes
 * back to the orchestrator, not to the welcome panel they already read. Only the sign-up
 * step is ever assumed done, because reading it is the whole of it.
 */
export function firstIncompleteOnboardingStep(progress: OnboardingProgress): OnboardingStep {
  if (!progress.vaultReady) return 'vault';
  if (!progress.modelReady) return 'model';
  if (!progress.orchestratorReady) return 'orchestrator';
  return 'orchestrator';
}

/** True when this step's outcome already exists, so the rail can show it as done. */
export function isOnboardingStepComplete(
  step: OnboardingStep,
  progress: OnboardingProgress
): boolean {
  if (step === 'signup') return true;
  if (step === 'vault') return progress.vaultReady;
  if (step === 'model') return progress.modelReady;
  return progress.orchestratorReady;
}

export function OnboardingRail({
  current,
  progress
}: {
  current: OnboardingStep;
  progress: OnboardingProgress;
}) {
  return (
    <ol className="space-y-1">
      {ONBOARDING_STEPS.map((step, index) => {
        const done = isOnboardingStepComplete(step.id, progress);
        const active = step.id === current;
        return (
          <li
            key={step.id}
            aria-current={active ? 'step' : undefined}
            className={clsx(
              'flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm',
              active ? 'bg-neon/10 text-content' : 'text-content-muted'
            )}
          >
            <span
              className={clsx(
                'w-6 h-6 rounded-full border flex items-center justify-center text-[11px] shrink-0',
                done
                  ? 'border-emerald-500/40 text-emerald-300'
                  : active
                    ? 'border-neon/50 text-neon'
                    : 'border-border text-content-faint'
              )}
            >
              {done ? <CheckIcon className="w-3.5 h-3.5" /> : index + 1}
            </span>
            <span className="truncate">{step.label}</span>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * Step 1 — sign up.
 *
 * There is no account to create anywhere else: signing up here means this machine becomes
 * the workspace. The panel says so plainly, and names the keychain that will hold the keys,
 * so nobody arrives at the credential field wondering where their key is about to go.
 */
export function OnboardingSignUpPanel({ vault }: { vault: VaultStatus | null }) {
  return (
    <div className="space-y-4">
      <p className="text-sm text-content-muted">
        Signing up creates your workspace on this machine. There is no account on our servers,
        nothing is uploaded, and no email address is asked for — setup is four short steps and you
        can leave at any point.
      </p>
      <ol className="space-y-2 text-sm">
        {[
          ['Sign up', 'Create the local workspace you are looking at now.'],
          ['LLM-wiki vault', 'Point the app at your own notes so agents can read them.'],
          ['One model', 'Connect a backend and choose the model that answers you.'],
          ['One orchestrator', 'Create the agent that plans work and delegates it.']
        ].map(([title, detail]) => (
          <li key={title} className="panel bg-overlay px-3.5 py-2.5">
            <div className="font-medium">{title}</div>
            <div className="text-[11px] text-content-faint mt-0.5">{detail}</div>
          </li>
        ))}
      </ol>
      <div className="panel bg-overlay p-3.5 text-sm" role="status">
        {vault?.available ? (
          <>
            <span className="chip !py-0.5 border-emerald-500/40 text-emerald-300 mr-2">
              <CheckIcon className="w-3 h-3" /> Encrypted
            </span>
            API keys you add later are encrypted by {vault.backend} and are never sent back to this
            window.
          </>
        ) : (
          <>
            <span className="chip !py-0.5 border-amber-500/40 text-amber-300 mr-2">
              No keychain
            </span>
            This system has no OS keychain available
            {vault?.backend ? ` (${vault.backend})` : ''}, so the app will refuse to store an API
            key rather than write one in the clear. You can still finish setup with a local backend
            such as Ollama.
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Step 3 — one model.
 *
 * Prop-driven so the wizard tests can render it without a store or a live IPC bridge.
 */
export function OnboardingModelPanel({
  connections,
  models,
  modelsLoading,
  modelsError,
  activeConnectionId,
  activeModel,
  onSelectConnection,
  onSelectModel
}: {
  connections: ConnectionConfig[];
  models: ModelInfo[];
  modelsLoading: boolean;
  modelsError: string | null;
  activeConnectionId: string | null;
  activeModel: string | null;
  onSelectConnection: (id: string) => void;
  onSelectModel: (model: string) => void;
}) {
  return (
    <div className="space-y-4">
      <div>
        <label className="label" htmlFor="onboarding-connection">
          Connection
        </label>
        <select
          id="onboarding-connection"
          className="field cursor-pointer"
          value={activeConnectionId ?? ''}
          onChange={(event) => onSelectConnection(event.currentTarget.value)}
        >
          <option value="">Choose a backend…</option>
          {connections.map((connection) => (
            <option key={connection.id} value={connection.id}>
              {connection.label} · {PROVIDER_META[connection.providerType].name}
            </option>
          ))}
        </select>
      </div>

      <div>
        <label className="label" htmlFor="onboarding-model">
          Model
        </label>
        <input
          id="onboarding-model"
          className="field"
          list="onboarding-models"
          value={activeModel ?? ''}
          disabled={!activeConnectionId}
          placeholder={modelsLoading ? 'Loading models…' : 'e.g. gpt-4o'}
          onChange={(event) => onSelectModel(event.currentTarget.value)}
        />
        <datalist id="onboarding-models">
          {models.map((model) => (
            <option key={model.id} value={model.id} />
          ))}
        </datalist>
        <p className="text-[11px] text-content-faint mt-1">
          {modelsError
            ? `The model list could not be read (${modelsError}) — type a model name instead.`
            : `${models.length} model${models.length === 1 ? '' : 's'} offered by this backend. You can change it later from the chat header.`}
        </p>
      </div>
    </div>
  );
}

/**
 * Step 4 — the one orchestration agent.
 *
 * Exactly one root orchestrator exists per team, so once there is one this panel states that
 * rather than offering to make a second.
 */
export function OnboardingOrchestratorPanel({
  existing,
  name,
  title,
  modelLabel,
  busy,
  error,
  onNameChange,
  onTitleChange,
  onCreate
}: {
  existing: AgentConfig | null;
  name: string;
  title: string;
  modelLabel: string | null;
  busy: boolean;
  error: string | null;
  onNameChange: (value: string) => void;
  onTitleChange: (value: string) => void;
  onCreate: () => void;
}) {
  if (existing) {
    return (
      <div className="space-y-3" role="status">
        <div className="panel bg-overlay p-4 flex items-center gap-3">
          <span className="w-9 h-9 rounded-lg bg-neon/15 text-neon flex items-center justify-center shrink-0">
            {existing.icon ?? '🧠'}
          </span>
          <div className="min-w-0">
            <div className="text-sm font-medium truncate">{existing.name}</div>
            <div className="text-[11px] text-content-faint truncate">{existing.title}</div>
          </div>
          <span className="chip !py-0.5 border-emerald-500/40 text-emerald-300 ml-auto">
            <CheckIcon className="w-3 h-3" /> Created
          </span>
        </div>
        <p className="text-sm text-content-muted">
          Your orchestrator is ready. Add team leads and specialists whenever you need them — it
          delegates to them and synthesizes what comes back.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-content-muted">
        The orchestrator is the agent you talk to. It does not act by itself: it breaks a goal into
        steps and hands each one to a teammate, so it is the only agent you need to start.
      </p>
      <div>
        <label className="label" htmlFor="onboarding-agent-name">
          Name
        </label>
        <input
          id="onboarding-agent-name"
          className="field"
          value={name}
          placeholder="Orchestrator"
          onChange={(event) => onNameChange(event.currentTarget.value)}
        />
      </div>
      <div>
        <label className="label" htmlFor="onboarding-agent-title">
          Title
        </label>
        <input
          id="onboarding-agent-title"
          className="field"
          value={title}
          placeholder="Chief of Staff"
          onChange={(event) => onTitleChange(event.currentTarget.value)}
        />
      </div>
      <p className="text-[11px] text-content-faint">
        {modelLabel
          ? `It will run on ${modelLabel}, and starts on the Draft autonomy level — it proposes actions and you send them.`
          : 'No model is selected yet, so it will be created without one. Assign a model from the agent editor before you run it.'}
      </p>
      {error && (
        <div className="text-xs text-red-300 bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2">
          {error}
        </div>
      )}
      <button className="btn-primary" disabled={busy} onClick={onCreate}>
        {busy ? 'Creating…' : 'Create orchestrator'}
      </button>
    </div>
  );
}

function ModelStep() {
  const connections = useAppStore((s) => s.connections);
  const models = useAppStore((s) => s.models);
  const modelsLoading = useAppStore((s) => s.modelsLoading);
  const modelsError = useAppStore((s) => s.modelsError);
  const settings = useAppStore((s) => s.settings);
  const setActiveConnection = useAppStore((s) => s.setActiveConnection);
  const setActiveModel = useAppStore((s) => s.setActiveModel);
  const [managing, setManaging] = useState(connections.length === 0);
  const autoSelected = useRef(false);

  const activeConnectionId = settings?.activeConnectionId ?? null;

  // A connection the user just added is almost always the one they meant to use, so it is
  // pre-selected once — never re-selected, which would fight a later manual choice.
  useEffect(() => {
    if (autoSelected.current || activeConnectionId || connections.length === 0) return;
    autoSelected.current = true;
    void setActiveConnection(connections[connections.length - 1].id);
  }, [connections, activeConnectionId, setActiveConnection]);

  useEffect(() => {
    if (connections.length === 0) setManaging(true);
  }, [connections.length]);

  return (
    <div className="space-y-4">
      {connections.length > 0 && (
        <OnboardingModelPanel
          connections={connections}
          models={models}
          modelsLoading={modelsLoading}
          modelsError={modelsError}
          activeConnectionId={activeConnectionId}
          activeModel={settings?.activeModel ?? null}
          onSelectConnection={(id) => void setActiveConnection(id || null)}
          onSelectModel={(model) => void setActiveModel(model.trim() || null)}
        />
      )}
      {managing ? (
        <div className="panel bg-overlay p-4">
          <ConnectionsManager />
        </div>
      ) : (
        <button className="btn-outline" onClick={() => setManaging(true)}>
          Add another connection
        </button>
      )}
    </div>
  );
}

function OrchestratorStep({ orchestrator }: { orchestrator: AgentConfig | null }) {
  const settings = useAppStore((s) => s.settings);
  const connections = useAppStore((s) => s.connections);
  const createAgent = useAgentStore((s) => s.createAgent);
  const [name, setName] = useState('');
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const connectionId = settings?.activeConnectionId ?? null;
  const model = settings?.activeModel ?? null;
  const connection = connections.find((candidate) => candidate.id === connectionId);
  const modelLabel = connection && model ? `${model} · ${connection.label}` : null;

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      await createAgent({
        role: 'orchestrator',
        name: name.trim() || 'Orchestrator',
        title: title.trim() || 'Chief of Staff',
        connectionId,
        model
      });
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <OnboardingOrchestratorPanel
      existing={orchestrator}
      name={name}
      title={title}
      modelLabel={modelLabel}
      busy={busy}
      error={error}
      onNameChange={setName}
      onTitleChange={setTitle}
      onCreate={() => void create()}
    />
  );
}

/**
 * First-run setup (sign up → llm-wiki vault → one model → one orchestrator).
 *
 * It opens only when onboarding has never been finished, every step can be left, and
 * leaving records the same completion as finishing — so the wizard interrupts a user once
 * and never again unless they ask for it from Settings.
 */
export function OnboardingWizard() {
  const vault = useAppStore((s) => s.vault);
  const settings = useAppStore((s) => s.settings);
  const connections = useAppStore((s) => s.connections);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const refreshSettings = useAppStore((s) => s.refreshSettings);
  const setPage = useAppStore((s) => s.setPage);
  const agents = useAgentStore((s) => s.agents);
  const initAgents = useAgentStore((s) => s.init);
  const [step, setStep] = useState<OnboardingStep>('signup');

  useEffect(() => {
    void initAgents();
  }, [initAgents]);

  const orchestrator = useMemo(
    () => agents.find((agent) => agent.role === 'orchestrator' && !agent.archived) ?? null,
    [agents]
  );

  const progress: OnboardingProgress = {
    vaultReady: Boolean(settings?.llmWikiPath),
    modelReady: Boolean(
      settings?.activeModel &&
      connections.some((connection) => connection.id === settings.activeConnectionId)
    ),
    orchestratorReady: Boolean(orchestrator)
  };

  const index = ONBOARDING_STEPS.findIndex((candidate) => candidate.id === step);
  const last = index === ONBOARDING_STEPS.length - 1;

  const finish = async () => {
    await updateSettings({ onboardingCompletedAt: Date.now() });
    setPage(orchestrator ? 'agents' : 'dashboard');
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-6 bg-black/70 backdrop-blur-sm">
      <div className="panel bg-surface w-full max-w-3xl max-h-[85vh] flex flex-col shadow-neon-lg">
        <header className="px-6 py-4 border-b border-border">
          <h1 className="text-base font-semibold">Set up Agent Control Panel</h1>
          <p className="text-xs text-content-muted mt-0.5">
            Step {index + 1} of {ONBOARDING_STEPS.length} · {ONBOARDING_STEPS[index].label}
          </p>
        </header>

        <div className="flex-1 min-h-0 flex">
          <nav className="w-48 shrink-0 border-r border-border p-3" aria-label="Setup steps">
            <OnboardingRail current={step} progress={progress} />
          </nav>
          <div className="flex-1 min-w-0 overflow-y-auto p-6">
            {step === 'signup' && <OnboardingSignUpPanel vault={vault} />}
            {step === 'vault' && (
              <div className="space-y-4">
                <p className="text-sm text-content-muted">
                  The llm-wiki is your own Markdown vault — identity, priorities, decisions. Agents
                  read a bounded slice of it for context and never write to it. This step is
                  optional; you can point at a vault later from Settings.
                </p>
                {/* The path is owned by the main process, so re-read it rather than assume it. */}
                <LlmWikiSetup onDone={() => void refreshSettings()} />
              </div>
            )}
            {step === 'model' && <ModelStep />}
            {step === 'orchestrator' && <OrchestratorStep orchestrator={orchestrator} />}
          </div>
        </div>

        <footer className="flex items-center gap-2 px-6 py-4 border-t border-border">
          <button className="btn-ghost" onClick={() => void finish()}>
            {last ? 'Skip the rest' : 'Skip setup'}
          </button>
          <div className="ml-auto flex gap-2">
            {index > 0 && (
              <button
                className="btn-outline"
                onClick={() => setStep(ONBOARDING_STEPS[index - 1].id)}
              >
                Back
              </button>
            )}
            {last ? (
              <button className="btn-primary" onClick={() => void finish()}>
                Finish
              </button>
            ) : (
              <button
                className="btn-primary"
                onClick={() =>
                  // From the welcome panel, skip ahead to whatever is not set up yet: a
                  // returning user should not be walked back through steps already done.
                  setStep(
                    step === 'signup'
                      ? firstIncompleteOnboardingStep(progress)
                      : ONBOARDING_STEPS[index + 1].id
                  )
                }
              >
                Continue
              </button>
            )}
          </div>
        </footer>
      </div>
    </div>
  );
}
