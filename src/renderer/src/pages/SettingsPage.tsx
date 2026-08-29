import { useEffect, useState } from 'react';
import clsx from 'clsx';
import {
  APP_THEMES,
  isAppTheme,
  type AgentSchedule,
  type AppSettings,
  type ConnectionConfig,
  type SkillDefinition,
  type SpeechEngineKind,
  type UpdateStatus
} from '@shared/types';
import { describeBackground } from '@shared/background';
import {
  SPEECH_RATE,
  checkTranscriptionSupport,
  clampSpeechRate,
  describeAudioDestination,
  type TranscriptionSupport
} from '@shared/voice';
import { voiceChoices, type SpeechVoiceLike } from '@/lib/speech';
import { useAppStore } from '@/store/useAppStore';
import { api } from '@/lib/api';
import { ConnectionsManager } from '@/components/ConnectionsManager';
import { PlusIcon, TrashIcon } from '@/components/icons';
import { LlmWikiSetup } from '@/components/LlmWikiSetup';

function Toggle({ on, onChange }: { on: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      type="button"
      onClick={() => onChange(!on)}
      className={clsx(
        'relative w-11 h-6 rounded-full transition-colors shrink-0',
        on ? 'bg-neon/70 shadow-neon-sm' : 'bg-white/10'
      )}
    >
      <span
        className={clsx(
          'absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white transition-transform',
          on && 'translate-x-5'
        )}
      />
    </button>
  );
}

/**
 * Opt-in in-app updates (US-1002).
 *
 * An update is remote code delivery, so the toggle is off until the user turns it on and
 * the copy says plainly that turning it on contacts a remote server. The status line is
 * whatever the main process reported — bounded and redacted — rendered as text, and no
 * control here ever blocks the page on a check.
 *
 * Exported so the settings tests can drive it without mounting the whole page.
 */
export function UpdatesSettings() {
  const settings = useAppStore((s) => s.settings);
  const update = useAppStore((s) => s.update);
  const updateChecking = useAppStore((s) => s.updateChecking);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const checkForUpdates = useAppStore((s) => s.checkForUpdates);
  const restartForUpdate = useAppStore((s) => s.restartForUpdate);

  return (
    <UpdatesSettingsPanel
      // Absent settings mean nothing has been read yet, which is not consent.
      enabled={settings?.autoUpdateEnabled ?? false}
      update={update}
      checking={updateChecking}
      onToggle={(v) => void updateSettings({ autoUpdateEnabled: v })}
      onCheck={() => void checkForUpdates()}
      onRestart={() => void restartForUpdate()}
    />
  );
}

/**
 * Presentation for {@link UpdatesSettings}, kept prop-driven so the settings tests can
 * render it directly. Zustand serves its *initial* snapshot during server rendering, so a
 * store-connected component cannot be driven by `setState` under `renderToStaticMarkup`.
 */
export function UpdatesSettingsPanel({
  enabled,
  update,
  checking,
  onToggle,
  onCheck,
  onRestart
}: {
  enabled: boolean;
  update: UpdateStatus | null;
  checking: boolean;
  onToggle: (value: boolean) => void;
  onCheck: () => void;
  onRestart: () => void;
}) {
  return (
    <div className="panel bg-surface p-3.5 space-y-3">
      <div className="flex items-start gap-3">
        <Toggle on={enabled} onChange={onToggle} />
        <div className="text-sm">
          Check for updates automatically
          <div className="text-[11px] text-content-faint mt-0.5 max-w-sm">
            Off by default. When on, the app contacts a remote update server over HTTPS to ask
            whether a newer signed release exists, downloads it in the background, and asks you
            before restarting. Nothing is sent about you or your conversations.
          </div>
        </div>
      </div>
      <div className="flex items-center gap-2">
        <button className="btn-outline" disabled={checking} onClick={onCheck}>
          {checking ? 'Checking…' : 'Check now'}
        </button>
        {update?.state === 'downloaded' && (
          <button className="btn-primary" onClick={onRestart}>
            Restart and install
          </button>
        )}
      </div>
      <p role="status" className="text-[11px] text-content-faint">
        {update ? update.message : 'Update status has not been read yet.'}
      </p>
    </div>
  );
}

/**
 * Opt-in background execution (US-1603).
 *
 * Off, closing the window quits the app and schedules stop — which is the fact users are
 * most often surprised by, so it is stated here whether the toggle is on or off. On, the
 * app keeps running with a tray item, so an agent can act while nobody is watching; that
 * is a consent, not a convenience, and it is never implied by simply having a schedule.
 *
 * Exported so the settings tests can drive it without mounting the whole page.
 */
export function BackgroundSettings() {
  const settings = useAppStore((s) => s.settings);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const [schedules, setSchedules] = useState<AgentSchedule[]>([]);

  useEffect(() => {
    // Read-only: the panel counts schedules to describe them, and never changes one.
    void api.schedules
      .list()
      .then(setSchedules)
      .catch(() => setSchedules([]));
  }, []);

  return (
    <BackgroundSettingsPanel
      // Absent settings mean nothing has been read yet, which is not consent.
      enabled={settings?.backgroundSchedulesEnabled ?? false}
      schedules={schedules}
      onToggle={(v) => void updateSettings({ backgroundSchedulesEnabled: v })}
    />
  );
}

/**
 * Presentation for {@link BackgroundSettings}, kept prop-driven so the settings tests can
 * render it directly. The description comes from the same shared rule the main process
 * uses to decide whether closing the window quits, so the page cannot describe a behaviour
 * the app does not have.
 */
export function BackgroundSettingsPanel({
  enabled,
  schedules,
  onToggle
}: {
  enabled: boolean;
  schedules: readonly AgentSchedule[];
  onToggle: (value: boolean) => void;
}) {
  return (
    <div className="panel bg-surface p-3.5 space-y-3">
      <div className="flex items-start gap-3">
        <Toggle on={enabled} onChange={onToggle} />
        <div className="text-sm">
          Keep schedules running after the window is closed
          <div className="text-[11px] text-content-faint mt-0.5 max-w-sm">
            Off by default. When on, the app stays running after you close the window so scheduled
            agents keep firing — they can start runs, spend tokens and use tools while you are not
            watching. Nothing leaves this machine that would not leave it anyway: it is the same
            app, the same keychain and the same local files, with no separate background service and
            no launch-at-login.
          </div>
        </div>
      </div>
      <p role="status" className="text-[11px] text-content-faint">
        {describeBackground({ enabled, schedules })}
      </p>
    </div>
  );
}

/**
 * Voice preferences (US-1501/US-1502).
 *
 * Both directions are consent-gated and both are off until the user turns them on: nothing
 * is read aloud, and no microphone is opened, by default. Sending audio off this machine is
 * a SECOND, separate consent, and the copy always names the exact host that would receive
 * it — so the page never leaves "does my audio leave the device?" ambiguous.
 *
 * Exported so the settings tests can drive it without mounting the whole page.
 */
export function VoiceSettings() {
  const settings = useAppStore((s) => s.settings);
  const connections = useAppStore((s) => s.connections);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const [voices, setVoices] = useState<SpeechVoiceLike[]>([]);
  const [synthesisReason, setSynthesisReason] = useState<string | null>(null);

  // Recomputed when the engine or its connection changes: the two engines offer different
  // voices, and a neural one can become unusable without the platform changing at all.
  useEffect(() => {
    const choices = voiceChoices(settings, connections);
    setVoices(choices.voices);
    setSynthesisReason(choices.unavailable);
  }, [settings, connections]);

  const connection = connections.find((item) => item.id === settings?.voiceConnectionId) ?? null;
  const support = checkTranscriptionSupport({
    // Absent settings mean nothing has been read yet, which is not consent.
    enabled: settings?.voiceInputEnabled ?? false,
    providerType: connection?.providerType ?? null,
    connectionName: connection?.label ?? null,
    baseUrl: connection?.baseUrl ?? null,
    model: settings?.voiceModel ?? null,
    allowRemoteAudio: settings?.voiceRemoteAudioAllowed ?? false
  });

  return (
    <VoiceSettingsPanel
      speakReplies={settings?.speakRepliesEnabled ?? false}
      engine={settings?.speechEngine ?? 'system'}
      speechConnectionId={settings?.speechConnectionId ?? null}
      speechModel={settings?.speechModel ?? ''}
      voiceUri={settings?.speechVoiceUri ?? null}
      rate={settings?.speechRate ?? SPEECH_RATE.default}
      lang={settings?.speechLang ?? ''}
      voices={voices}
      synthesisReason={synthesisReason}
      voiceInput={settings?.voiceInputEnabled ?? false}
      allowRemoteAudio={settings?.voiceRemoteAudioAllowed ?? false}
      connectionId={settings?.voiceConnectionId ?? null}
      model={settings?.voiceModel ?? ''}
      connections={connections}
      support={support}
      onChange={(patch) => void updateSettings(patch)}
    />
  );
}

/**
 * Presentation for {@link VoiceSettings}, kept prop-driven for the same reason
 * {@link UpdatesSettingsPanel} is: zustand serves its *initial* snapshot during server
 * rendering, so a store-connected component cannot be driven by `setState` in a test.
 */
export function VoiceSettingsPanel({
  speakReplies,
  engine,
  speechConnectionId,
  speechModel,
  voiceUri,
  rate,
  lang,
  voices,
  synthesisReason,
  voiceInput,
  allowRemoteAudio,
  connectionId,
  model,
  connections,
  support,
  onChange
}: {
  speakReplies: boolean;
  engine: SpeechEngineKind;
  speechConnectionId: string | null;
  speechModel: string;
  voiceUri: string | null;
  rate: number;
  lang: string;
  voices: SpeechVoiceLike[];
  synthesisReason: string | null;
  voiceInput: boolean;
  allowRemoteAudio: boolean;
  connectionId: string | null;
  model: string;
  connections: ConnectionConfig[];
  support: TranscriptionSupport;
  onChange: (patch: Partial<AppSettings>) => void;
}) {
  return (
    <div className="space-y-3">
      <div className="panel bg-surface p-3.5 space-y-3">
        <div className="flex items-start gap-3">
          <Toggle on={speakReplies} onChange={(v) => onChange({ speakRepliesEnabled: v })} />
          <div className="text-sm">
            Read replies aloud
            <div className="text-[11px] text-content-faint mt-0.5 max-w-sm">
              Off by default. When on, a reply is spoken as it arrives and stops the moment you
              cancel it. Only voices installed on this machine are used, so the reply text is never
              sent to a speech service. Code blocks are announced, not read out.
            </div>
          </div>
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          <div>
            <label className="label" htmlFor="speech-engine">
              Engine
            </label>
            <select
              id="speech-engine"
              className="field cursor-pointer"
              value={engine}
              onChange={(event) =>
                onChange({ speechEngine: event.currentTarget.value as SpeechEngineKind })
              }
            >
              <option value="system">Platform voices</option>
              <option value="neural">Neural voice on this machine</option>
            </select>
          </div>
          {engine === 'neural' && (
            <>
              <div>
                <label className="label" htmlFor="speech-connection">
                  Speech connection
                </label>
                <select
                  id="speech-connection"
                  className="field cursor-pointer"
                  value={speechConnectionId ?? ''}
                  onChange={(event) =>
                    onChange({ speechConnectionId: event.currentTarget.value || null })
                  }
                >
                  <option value="">None</option>
                  {connections.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="label" htmlFor="speech-model">
                  Speech model
                </label>
                <input
                  id="speech-model"
                  className="field"
                  placeholder="kokoro"
                  value={speechModel}
                  onChange={(event) => onChange({ speechModel: event.currentTarget.value || null })}
                />
              </div>
            </>
          )}
        </div>
        {engine === 'neural' && (
          <p className="text-[11px] text-content-faint max-w-sm">
            A neural voice sends the reply text to the synthesis server, so only a server on this
            machine is accepted — for example <span className="font-mono">127.0.0.1</span>. Anything
            else is refused rather than spoken.
          </p>
        )}
        {synthesisReason ? (
          <p role="status" className="text-[11px] text-amber-300">
            {synthesisReason}
          </p>
        ) : (
          <div className="grid gap-3 sm:grid-cols-3">
            <div>
              <label className="label" htmlFor="speech-voice">
                Voice
              </label>
              <select
                id="speech-voice"
                className="field cursor-pointer"
                value={voiceUri ?? ''}
                onChange={(event) =>
                  onChange({ speechVoiceUri: event.currentTarget.value || null })
                }
              >
                <option value="">System default</option>
                {voices.map((voice) => (
                  <option key={voice.voiceURI} value={voice.voiceURI}>
                    {voice.name} · {voice.lang}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="label" htmlFor="speech-rate">
                Rate
              </label>
              <input
                id="speech-rate"
                className="field"
                type="number"
                step={0.1}
                min={SPEECH_RATE.min}
                max={SPEECH_RATE.max}
                value={rate}
                onChange={(event) =>
                  onChange({ speechRate: clampSpeechRate(Number(event.currentTarget.value)) })
                }
              />
            </div>
            <div>
              <label className="label" htmlFor="speech-lang">
                Language
              </label>
              <input
                id="speech-lang"
                className="field"
                placeholder="Follow the voice"
                value={lang}
                onChange={(event) => onChange({ speechLang: event.currentTarget.value || null })}
              />
            </div>
          </div>
        )}
      </div>

      <div className="panel bg-surface p-3.5 space-y-3">
        <div className="flex items-start gap-3">
          <Toggle on={voiceInput} onChange={(v) => onChange({ voiceInputEnabled: v })} />
          <div className="text-sm">
            Speak to an agent
            <div className="text-[11px] text-content-faint mt-0.5 max-w-sm">
              Off by default. When on, a push-to-talk control appears in the composer. The
              microphone is only open while you hold it, a recording is never saved, and the
              transcript lands in the composer for you to read and edit before it is sent.
            </div>
          </div>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className="label" htmlFor="voice-connection">
              Transcription connection
            </label>
            <select
              id="voice-connection"
              className="field cursor-pointer"
              value={connectionId ?? ''}
              onChange={(event) =>
                onChange({ voiceConnectionId: event.currentTarget.value || null })
              }
            >
              <option value="">None</option>
              {connections.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="label" htmlFor="voice-model">
              Transcription model
            </label>
            <input
              id="voice-model"
              className="field"
              placeholder="whisper-1"
              value={model}
              onChange={(event) => onChange({ voiceModel: event.currentTarget.value || null })}
            />
          </div>
        </div>
        <div className="flex items-start gap-3">
          <Toggle
            on={allowRemoteAudio}
            onChange={(v) => onChange({ voiceRemoteAudioAllowed: v })}
          />
          <div className="text-sm">
            Allow audio to leave this machine
            <div className="text-[11px] text-content-faint mt-0.5 max-w-sm">
              Off by default. Leave it off and recording only works when the transcription
              connection points at this machine — for example a local server on
              <span className="font-mono"> 127.0.0.1</span>. Turn it on and your recorded audio is
              uploaded to that connection to be turned into text.
            </div>
          </div>
        </div>
        <p role="status" className="text-[11px] text-content-faint">
          {describeAudioDestination(support)} {support.ok ? '' : support.message}
        </p>
      </div>
    </div>
  );
}

export function SettingsPage() {
  const { settings, vault, updateSettings } = useAppStore();
  const [clientId, setClientId] = useState(settings?.githubClientId ?? '');
  const [skills, setSkills] = useState<SkillDefinition[]>([]);
  const [skillError, setSkillError] = useState<string | null>(null);

  useEffect(() => {
    void api.skills
      .list()
      .then(setSkills)
      .catch((error: Error) => setSkillError(error.message));
  }, []);

  if (!settings) return null;

  return (
    <div className="flex-1 flex flex-col min-h-0">
      <div className="app-drag h-11 shrink-0" />
      <div className="flex-1 overflow-y-auto">
        <div className="max-w-3xl mx-auto px-8 py-4 pb-12 space-y-8">
          <div>
            <h1 className="text-2xl font-semibold mb-1">Settings</h1>
            <p className="text-content-muted text-sm">
              Manage backends and application preferences.
            </p>
          </div>

          <section>
            <h2 className="text-sm font-semibold mb-3">First-run setup</h2>
            <div className="panel bg-surface p-3.5 flex items-center gap-3">
              <div className="text-sm flex-1">
                {settings.onboardingCompletedAt
                  ? `Setup finished on ${new Date(settings.onboardingCompletedAt).toLocaleDateString()}.`
                  : 'Setup has not been finished yet.'}
                <div className="text-[11px] text-content-faint mt-0.5 max-w-sm">
                  Re-opens the four-step wizard — sign up, llm-wiki vault, one model, one
                  orchestrator. Nothing you have already configured is reset.
                </div>
              </div>
              <button
                className="btn-outline"
                onClick={() => void updateSettings({ onboardingCompletedAt: null })}
              >
                Run setup again
              </button>
            </div>
          </section>

          <section>
            <h2 className="text-sm font-semibold mb-3">Appearance</h2>
            <div className="panel bg-surface p-4">
              <label className="label" htmlFor="app-theme">
                Theme
              </label>
              <select
                id="app-theme"
                className="field cursor-pointer"
                value={settings.theme}
                onChange={(event) => {
                  const theme = event.currentTarget.value;
                  if (!isAppTheme(theme)) throw new Error(`Unsupported theme: ${theme}`);
                  void updateSettings({ theme });
                }}
              >
                {APP_THEMES.map((theme) => (
                  <option key={theme.id} value={theme.id}>
                    {theme.label}
                  </option>
                ))}
              </select>
              <p className="text-[11px] text-content-faint mt-1.5">
                Applies immediately across the application and is remembered for future launches.
              </p>
            </div>
          </section>

          <section>
            <h2 className="text-sm font-semibold mb-3">Connections</h2>
            <div className="panel bg-surface p-4">
              <ConnectionsManager />
            </div>
          </section>

          <section>
            <h2 className="text-sm font-semibold mb-3">Human llm-wiki</h2>
            <LlmWikiSetup />
          </section>

          <section>
            <div className="flex items-center gap-3 mb-3">
              <div className="flex-1">
                <h2 className="text-sm font-semibold">Skills library</h2>
                <p className="text-[11px] text-content-faint mt-0.5">
                  Import Markdown instructions, then assign them in the agent editor.
                </p>
              </div>
              <button
                className="btn-primary"
                onClick={() => {
                  setSkillError(null);
                  void api.skills
                    .import()
                    .then(setSkills)
                    .catch((error: Error) => setSkillError(error.message));
                }}
              >
                <PlusIcon className="w-4 h-4" /> Import skill
              </button>
            </div>
            <div className="panel bg-surface overflow-hidden">
              {skills.map((skill) => (
                <div
                  key={skill.id}
                  className="px-4 py-3 border-b border-border last:border-0 flex items-center gap-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium truncate">{skill.name}</div>
                    <div className="text-[11px] text-content-faint truncate">
                      {skill.description} · {skill.sourceFile}
                    </div>
                  </div>
                  <button
                    className="btn-danger !p-2"
                    title={`Delete ${skill.name}`}
                    onClick={() => void api.skills.delete(skill.id).then(setSkills)}
                  >
                    <TrashIcon className="w-4 h-4" />
                  </button>
                </div>
              ))}
              {skills.length === 0 && (
                <p className="px-4 py-5 text-xs text-content-faint">No uploaded skills yet.</p>
              )}
            </div>
            {skillError && <p className="mt-2 text-xs text-red-300">{skillError}</p>}
          </section>

          <section>
            <h2 className="text-sm font-semibold mb-3">Security</h2>
            <div className="panel bg-surface p-3.5 flex items-center gap-3">
              <span
                className={clsx(
                  'w-2 h-2 rounded-full',
                  vault?.available ? 'bg-emerald-400 shadow-neon-sm' : 'bg-amber-400'
                )}
              />
              <div className="text-sm">
                {vault?.available ? 'Keys are encrypted at rest' : 'OS encryption unavailable'}
                <div className="text-[11px] text-content-faint">
                  Backend: {vault?.backend ?? 'unknown'}
                </div>
              </div>
            </div>
          </section>

          <section>
            <h2 className="text-sm font-semibold mb-3">Experimental</h2>
            <div className="panel bg-surface p-3.5 flex items-start gap-3">
              <Toggle
                on={settings.experimentalCopilot}
                onChange={(v) => void updateSettings({ experimentalCopilot: v })}
              />
              <div className="text-sm">
                Enable GitHub Copilot backend
                <div className="text-[11px] text-content-faint mt-0.5 max-w-sm">
                  Uses your Copilot subscription via device login. This is unofficial and may
                  violate GitHub's Terms of Service. Off by default.
                </div>
              </div>
            </div>
          </section>

          <section>
            <h2 className="text-sm font-semibold mb-3">Voice</h2>
            <VoiceSettings />
          </section>

          <section>
            <h2 className="text-sm font-semibold mb-3">Background execution</h2>
            <BackgroundSettings />
          </section>

          <section>
            <h2 className="text-sm font-semibold mb-3">Updates</h2>
            <UpdatesSettings />
          </section>

          <section>
            <h2 className="text-sm font-semibold mb-3">GitHub device login</h2>
            <label className="label">OAuth client id (advanced)</label>
            <div className="flex gap-2">
              <input
                className="field font-mono text-xs"
                value={clientId}
                onChange={(e) => setClientId(e.target.value)}
              />
              <button
                className="btn-outline"
                onClick={() => void updateSettings({ githubClientId: clientId.trim() })}
              >
                Save
              </button>
            </div>
            <p className="text-[11px] text-content-faint mt-1.5">
              Client id used for the GitHub device flow. Defaults to the public Copilot client id.
            </p>
          </section>

          <section>
            <h2 className="text-sm font-semibold mb-3">About</h2>
            <p className="text-xs text-content-muted">
              Agent Control Panel · v0.1.0. All data and encrypted keys are stored locally on this
              machine.
            </p>
            <button
              className="btn-ghost !px-2 mt-1 text-xs"
              onClick={() => void api.shell.openExternal('https://ollama.com')}
            >
              Get Ollama for local models →
            </button>
          </section>
        </div>
      </div>
    </div>
  );
}
