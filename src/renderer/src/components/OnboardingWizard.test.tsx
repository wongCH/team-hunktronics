import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentConfig, ConnectionConfig, VaultStatus } from '@shared/types';
import { ONBOARDING_STEPS } from '@shared/types';

vi.mock('@/lib/api', () => ({
  api: {
    llmWiki: { status: vi.fn(async () => null) },
    agents: { list: vi.fn(async () => []), save: vi.fn(), get: vi.fn() },
    settings: { get: vi.fn(), set: vi.fn() },
    connections: { list: vi.fn(async () => []) }
  }
}));

import {
  OnboardingModelPanel,
  OnboardingOrchestratorPanel,
  OnboardingRail,
  OnboardingSignUpPanel,
  OnboardingWizard,
  firstIncompleteOnboardingStep,
  isOnboardingStepComplete,
  type OnboardingProgress
} from './OnboardingWizard';

/**
 * First-run setup: sign up, reference an llm-wiki vault, connect one model, then create the
 * one orchestration agent.
 *
 * What matters here is that the wizard never overstates what has happened. "Signing up"
 * creates nothing remote and must not imply an account; the encryption line must reflect
 * the keychain that is actually available; and the last step must not offer to create a
 * second root orchestrator once one exists.
 */
function progress(patch: Partial<OnboardingProgress> = {}): OnboardingProgress {
  return { vaultReady: false, modelReady: false, orchestratorReady: false, ...patch };
}

function vault(patch: Partial<VaultStatus> = {}): VaultStatus {
  return { available: true, backend: 'macOS Keychain', ...patch };
}

function connection(patch: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return {
    id: 'connection-1',
    providerType: 'openai',
    label: 'Work OpenAI',
    hasKey: true,
    createdAt: 1,
    updatedAt: 1,
    ...patch
  };
}

function agent(patch: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id: 'agent-1',
    name: 'Riley',
    title: 'Chief of Staff',
    role: 'orchestrator',
    reportsTo: null,
    connectionId: 'connection-1',
    model: 'gpt-4o',
    soul: '# Riley',
    tools: [],
    skills: [],
    autonomy: 'draft',
    delegatesTo: [],
    createdAt: 1,
    updatedAt: 1,
    ...patch
  };
}

function modelPanel(props: Partial<Parameters<typeof OnboardingModelPanel>[0]> = {}): string {
  return renderToStaticMarkup(
    <OnboardingModelPanel
      connections={[connection()]}
      models={[{ id: 'gpt-4o' }]}
      modelsLoading={false}
      modelsError={null}
      activeConnectionId={null}
      activeModel={null}
      onSelectConnection={() => {}}
      onSelectModel={() => {}}
      {...props}
    />
  );
}

function orchestratorPanel(
  props: Partial<Parameters<typeof OnboardingOrchestratorPanel>[0]> = {}
): string {
  return renderToStaticMarkup(
    <OnboardingOrchestratorPanel
      existing={null}
      name=""
      title=""
      modelLabel="gpt-4o · Work OpenAI"
      busy={false}
      error={null}
      onNameChange={() => {}}
      onTitleChange={() => {}}
      onCreate={() => {}}
      {...props}
    />
  );
}

describe('onboarding step order', () => {
  it('walks sign up, vault, model, then orchestrator', () => {
    expect(ONBOARDING_STEPS.map((step) => step.id)).toEqual([
      'signup',
      'vault',
      'model',
      'orchestrator'
    ]);
  });

  it('resumes at the first outcome that does not exist yet', () => {
    expect(firstIncompleteOnboardingStep(progress())).toBe('vault');
    expect(firstIncompleteOnboardingStep(progress({ vaultReady: true }))).toBe('model');
    expect(firstIncompleteOnboardingStep(progress({ vaultReady: true, modelReady: true }))).toBe(
      'orchestrator'
    );
  });

  it('ends on the orchestrator step even when everything is already set up', () => {
    expect(
      firstIncompleteOnboardingStep(
        progress({ vaultReady: true, modelReady: true, orchestratorReady: true })
      )
    ).toBe('orchestrator');
  });

  it('marks a step done only once its outcome exists', () => {
    expect(isOnboardingStepComplete('signup', progress())).toBe(true);
    expect(isOnboardingStepComplete('vault', progress())).toBe(false);
    expect(isOnboardingStepComplete('model', progress({ modelReady: true }))).toBe(true);
    expect(isOnboardingStepComplete('orchestrator', progress({ modelReady: true }))).toBe(false);
  });

  it('shows the step the user is on as the current one', () => {
    const html = renderToStaticMarkup(<OnboardingRail current="model" progress={progress()} />);

    expect(html).toContain('aria-current="step"');
    ONBOARDING_STEPS.forEach((step) => expect(html).toContain(step.label));
  });
});

describe('sign-up step', () => {
  it('says the workspace is local and no account is created', () => {
    const html = renderToStaticMarkup(<OnboardingSignUpPanel vault={vault()} />);

    expect(html).toMatch(/no account on our servers/i);
    expect(html).toMatch(/nothing is uploaded/i);
    expect(html).toMatch(/no email address/i);
  });

  it('names the keychain that will hold the keys', () => {
    expect(renderToStaticMarkup(<OnboardingSignUpPanel vault={vault()} />)).toContain(
      'macOS Keychain'
    );
  });

  it('does not promise encryption when no keychain is available', () => {
    const html = renderToStaticMarkup(
      <OnboardingSignUpPanel vault={vault({ available: false, backend: 'none' })} />
    );

    expect(html).toContain('refuse to store an API key');
    expect(html).not.toMatch(/are encrypted by/i);
  });

  it('stays honest before the vault status has been read', () => {
    const html = renderToStaticMarkup(<OnboardingSignUpPanel vault={null} />);

    expect(html).toContain('refuse to store an API key');
  });

  it('previews all four steps so the length of setup is known upfront', () => {
    const html = renderToStaticMarkup(<OnboardingSignUpPanel vault={vault()} />);

    expect(html).toContain('LLM-wiki vault');
    expect(html).toContain('One model');
    expect(html).toContain('One orchestrator');
  });
});

describe('model step', () => {
  it('offers every connection with the backend it speaks to', () => {
    expect(modelPanel()).toContain('Work OpenAI · OpenAI');
  });

  it('keeps the model field inert until a connection is chosen', () => {
    expect(modelPanel()).toContain('disabled');
    expect(modelPanel({ activeConnectionId: 'connection-1' })).not.toContain('disabled=""');
  });

  it('invites a typed model name when the catalog could not be read', () => {
    const html = modelPanel({ modelsError: 'HTTP 401', models: [] });

    expect(html).toContain('HTTP 401');
    expect(html).toMatch(/type a model name/i);
  });

  it('renders a backend error as inert text', () => {
    const html = modelPanel({ modelsError: '<img src=x onerror=alert(1)>' });

    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });
});

describe('orchestrator step', () => {
  it('says what the orchestrator is for before asking for a name', () => {
    const html = orchestratorPanel();

    expect(html).toContain('does not act by itself');
    expect(html).toContain('hands each one to a teammate');
    expect(html).toContain('Create orchestrator');
  });

  it('names the model it will run on, and the autonomy it starts at', () => {
    expect(orchestratorPanel()).toContain('gpt-4o · Work OpenAI');
    expect(orchestratorPanel()).toMatch(/Draft autonomy/);
  });

  it('says the agent will have no model rather than implying one', () => {
    const html = orchestratorPanel({ modelLabel: null });

    expect(html).toMatch(/No model is selected/i);
    expect(html).not.toContain('Draft autonomy');
  });

  it('never offers to create a second root orchestrator', () => {
    const html = orchestratorPanel({ existing: agent() });

    expect(html).not.toContain('Create orchestrator');
    expect(html).toContain('Riley');
    expect(html).toContain('Created');
  });

  it('reports a failed creation in place instead of losing it', () => {
    expect(orchestratorPanel({ error: 'Agent name already used.' })).toContain(
      'Agent name already used.'
    );
  });

  it('blocks a second submit while one is in flight', () => {
    expect(orchestratorPanel({ busy: true })).toContain('disabled');
  });
});

/**
 * The assembled wizard, rendered as a brand-new install sees it: no settings read yet, no
 * connections, no agents. It must open on the welcome panel and offer a way out, because
 * anything that throws here blocks the whole app behind a modal on first launch.
 */
describe('assembled wizard', () => {
  it('opens on the sign-up step and can always be left', () => {
    const html = renderToStaticMarkup(<OnboardingWizard />);

    expect(html).toContain('Set up Agent Control Panel');
    expect(html).toContain(`Step 1 of ${ONBOARDING_STEPS.length} · Sign up`);
    expect(html).toContain('Skip setup');
    expect(html).toContain('Continue');
  });

  it('offers no Back button on the first step', () => {
    expect(renderToStaticMarkup(<OnboardingWizard />)).not.toContain('>Back<');
  });
});
