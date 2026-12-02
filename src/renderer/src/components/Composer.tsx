import { useEffect, useRef, useState } from 'react';
import type { SVGProps } from 'react';
import clsx from 'clsx';
import type { PromptPreset } from '@shared/types';
import { FILE_LIMITS, IMAGE_LIMITS } from '@shared/types';
import { checkVisionSupport } from '@shared/vision';
import {
  HANDS_FREE,
  checkTranscriptionSupport,
  describeAudioDestination,
  handsFreeGate,
  type HandsFreeGate,
  type TranscriptionSupport
} from '@shared/voice';
import { boundedMessage, useChatStore } from '@/store/useChatStore';
import { useAppStore } from '@/store/useAppStore';
import { useAgentStore } from '@/store/useAgentStore';
import { api } from '@/lib/api';
import {
  MicrophoneCapture,
  NO_MICROPHONE_API_MESSAGE,
  browserLevelHost,
  browserRecorderHost
} from '@/lib/microphone';
import { ActivityIcon, ImageIcon, MicIcon, PaperclipIcon, SendIcon, StopIcon, XIcon } from './icons';

/** How often the hands-free loop re-reads whether a tool is waiting on the user. */
const APPROVAL_POLL_MS = 2_000;

/** Human-readable size for one attachment chip. */
function formatBytes(byteLength: number): string {
  if (byteLength < 1024) return `${byteLength} B`;
  if (byteLength < 1024 * 1024) return `${Math.round(byteLength / 1024)} KB`;
  return `${Math.round((byteLength / (1024 * 1024)) * 10) / 10} MB`;
}

/**
 * Staged attachments, each removable before the message is sent (US-801).
 *
 * The name is a display string the main process already stripped and bounded, and it is
 * rendered as a text node — an attachment file name is attacker-chosen, so it never becomes
 * markup and never becomes a path.
 *
 * Exported so the rendering-safety test can pin that escaping directly.
 */
export function AttachmentList({
  attachments,
  onRemove,
  disabled = false,
  icon: Icon = ImageIcon,
  testId = 'composer-attachments'
}: {
  attachments: Array<{ name: string; byteLength: number }>;
  onRemove: (index: number) => void;
  disabled?: boolean;
  icon?: (props: SVGProps<SVGSVGElement>) => JSX.Element;
  testId?: string;
}) {
  if (!attachments.length) return null;
  return (
    <ul className="flex flex-wrap gap-1.5 px-1 pb-1.5" data-testid={testId}>
      {attachments.map((attachment, index) => (
        <li
          key={`${attachment.name}::${index}`}
          className="flex items-center gap-1.5 rounded-lg border border-border bg-white/[0.03] px-2 py-1 text-[11px] text-content-muted"
        >
          <Icon className="h-3.5 w-3.5 shrink-0" />
          <span className="max-w-[14rem] truncate">{attachment.name}</span>
          <span className="text-content-faint">{formatBytes(attachment.byteLength)}</span>
          <button
            type="button"
            className="btn-ghost !p-0.5"
            title={`Remove ${attachment.name}`}
            aria-label={`Remove ${attachment.name}`}
            disabled={disabled}
            onClick={() => onRemove(index)}
          >
            <XIcon className="h-3 w-3" />
          </button>
        </li>
      ))}
    </ul>
  );
}

/**
 * Preset picker for the active conversation (US-601).
 *
 * Only the selected connection's presets are offered, because a preset carries provider
 * parameters that another backend would reject. A preset name is user-authored text and is
 * rendered as a plain text node.
 *
 * Exported so the rendering test can drive it without the store.
 */
export function PresetPicker({
  presets,
  activeId,
  disabled = false,
  onSelect
}: {
  presets: PromptPreset[];
  activeId: string | null;
  disabled?: boolean;
  onSelect: (id: string | null) => void;
}) {
  if (!presets.length) return null;
  return (
    <div className="flex items-center gap-2 px-1 pb-1.5" data-testid="composer-presets">
      <label className="text-[11px] text-content-faint" htmlFor="acp-composer-preset">
        Preset
      </label>
      <select
        id="acp-composer-preset"
        className="field !py-1 !text-[11px] max-w-[16rem]"
        value={activeId ?? ''}
        disabled={disabled}
        onChange={(event) => onSelect(event.target.value || null)}
      >
        <option value="">None</option>
        {presets.map((preset) => (
          <option key={preset.id} value={preset.id}>
            {preset.name}
          </option>
        ))}
      </select>
    </div>
  );
}

/** Where one dictation turn has got to (US-1501). */
export type DictationPhase = 'idle' | 'recording' | 'transcribing';

/**
 * Push-to-talk button (US-1501).
 *
 * Rendered only when the user has turned dictation on, and refused with a reason — never
 * silently — when the platform cannot record or the chosen connection cannot transcribe.
 * While the microphone is open the button is unmistakably live: it turns red, pulses, and
 * reports itself as pressed, so it is never ambiguous whether something is listening.
 *
 * Exported prop-driven so the tests can drive every state; zustand serves its *initial*
 * snapshot under `renderToStaticMarkup`, so a store-connected component cannot be.
 */
export function MicrophoneButton({
  enabled,
  phase,
  reason,
  onStart,
  onStop
}: {
  enabled: boolean;
  phase: DictationPhase;
  /** Why recording cannot start, or null when it can. */
  reason: string | null;
  onStart: () => void;
  onStop: () => void;
}) {
  if (!enabled) return null;
  const recording = phase === 'recording';
  const label = recording
    ? 'Stop recording'
    : phase === 'transcribing'
      ? 'Turning your recording into text'
      : 'Record a message';
  return (
    <button
      type="button"
      data-testid="composer-microphone"
      className={clsx(
        'btn-ghost !p-2',
        recording && 'animate-pulse !text-red-300 !border-red-500/50 !bg-red-500/10'
      )}
      title={reason ?? label}
      aria-label={label}
      aria-pressed={recording}
      aria-describedby="acp-dictation-hint"
      disabled={(!recording && reason !== null) || phase === 'transcribing'}
      onClick={recording ? onStop : onStart}
    >
      {recording ? <StopIcon className="w-4 h-4" /> : <MicIcon className="w-4 h-4" />}
    </button>
  );
}

/**
 * The single control that enters and — more importantly — leaves hands-free mode (US-1503).
 *
 * While the mode is on this button is never disabled, whatever else is happening: a
 * continuous microphone loop must always have one visible way out, and the handler it
 * calls closes the capture as well as the mode.
 *
 * Exported prop-driven so the tests can pin that, since zustand serves its *initial*
 * snapshot under `renderToStaticMarkup`.
 */
export function HandsFreeButton({
  enabled,
  active,
  reason,
  onEnter,
  onExit
}: {
  enabled: boolean;
  active: boolean;
  /** Why hands-free cannot start, or null when it can. */
  reason: string | null;
  onEnter: () => void;
  onExit: () => void;
}) {
  if (!enabled) return null;
  const label = active ? 'Exit hands-free conversation' : 'Start hands-free conversation';
  return (
    <button
      type="button"
      data-testid="composer-hands-free"
      className={clsx(
        'btn-ghost !p-2',
        active && '!text-red-300 !border-red-500/50 !bg-red-500/10'
      )}
      title={active ? label : (reason ?? label)}
      aria-label={label}
      aria-pressed={active}
      aria-describedby="acp-dictation-hint"
      // Leaving is always available; only entering can be refused.
      disabled={!active && reason !== null}
      onClick={active ? onExit : onEnter}
    >
      {active ? <XIcon className="w-4 h-4" /> : <ActivityIcon className="w-4 h-4" />}
    </button>
  );
}

/**
 * The spoken half of the composer's status line (US-1501, US-1503).
 *
 * The recording indicator is a live region, so the microphone being open is announced and
 * not merely drawn. Errors are shown verbatim from the main process or from the recorder's
 * own actionable messages, and where the audio goes is stated before anything is recorded.
 *
 * In hands-free mode the loop's own state replaces the push-to-talk line: the user is not
 * pressing anything, so "press stop when you have finished" would be a lie, and whether the
 * microphone is open right now is the one fact that must always be on screen.
 */
export function DictationStatus({
  enabled,
  phase,
  reason,
  error,
  destination,
  handsFree = null
}: {
  enabled: boolean;
  phase: DictationPhase;
  reason: string | null;
  error: string | null;
  destination: string;
  handsFree?: HandsFreeGate | null;
}) {
  if (!enabled) return null;
  const loop = handsFree && handsFree.state !== 'off' ? handsFree : null;
  return (
    <div data-testid="dictation-status">
      <p role="status" aria-live="polite" className="mt-1.5 px-1 text-[11px]">
        {loop && (
          <span className={loop.listen ? 'text-red-300' : 'text-content-muted'}>
            {loop.listen && (
              <span className="mr-1.5 inline-block h-2 w-2 rounded-full bg-red-400 align-middle animate-pulse" />
            )}
            {loop.message}
          </span>
        )}
        {!loop && phase === 'recording' && (
          <span className="text-red-300">
            <span className="mr-1.5 inline-block h-2 w-2 rounded-full bg-red-400 align-middle animate-pulse" />
            Recording — the microphone is open. Press stop when you have finished.
          </span>
        )}
        {!loop && phase === 'transcribing' && (
          <span className="text-content-muted">Turning your recording into text…</span>
        )}
        {!loop && phase === 'idle' && <span className="text-content-faint">{destination}</span>}
      </p>
      {error && (
        <p role="alert" className="mt-1 px-1 text-[11px] text-red-300">
          {error}
        </p>
      )}
      {!error && reason && phase === 'idle' && (
        <p className="mt-1 px-1 text-[11px] text-amber-300">{reason}</p>
      )}
      <span id="acp-dictation-hint" className="sr-only">
        {reason ??
          (loop
            ? `${destination} Hands-free is on: your turn is sent as soon as you stop speaking, the microphone is muted while the agent replies, and a tool waiting for approval pauses the loop.`
            : `${destination} The transcript lands in the message box for you to read and edit; nothing is sent until you send it.`)}
      </span>
    </div>
  );
}

export function Composer({ compact = false }: { compact?: boolean }) {
  const [text, setText] = useState('');
  const { sendMessage, stop, isStreaming, selectedAgentId } = useChatStore();
  const activeId = useChatStore((s) => s.activeId);
  const conversations = useChatStore((s) => s.conversations);
  const setPreset = useChatStore((s) => s.setPreset);
  const attachments = useChatStore((s) => s.attachments);
  const fileAttachments = useChatStore((s) => s.fileAttachments);
  const attachmentError = useChatStore((s) => s.attachmentError);
  const attachImages = useChatStore((s) => s.attachImages);
  const attachFiles = useChatStore((s) => s.attachFiles);
  const removeAttachment = useChatStore((s) => s.removeAttachment);
  const removeFileAttachment = useChatStore((s) => s.removeFileAttachment);
  const settings = useAppStore((s) => s.settings);
  const presets = useAppStore((s) => s.presets);
  const connections = useAppStore((s) => s.connections);
  const agents = useAgentStore((s) => s.agents);
  const initAgents = useAgentStore((s) => s.init);
  const selectedAgent = agents.find((agent) => agent.id === selectedAgentId && !agent.archived);
  const ready = selectedAgent
    ? Boolean(selectedAgent.connectionId && selectedAgent.model)
    : Boolean(settings?.activeConnectionId && settings?.activeModel);
  const taRef = useRef<HTMLTextAreaElement>(null);

  const conversation = conversations.find((item) => item.id === activeId);
  // A preset belongs to one connection, so only that connection's presets are offered.
  const connectionId =
    conversation?.connectionId ??
    selectedAgent?.connectionId ??
    settings?.activeConnectionId ??
    null;
  const available = presets.filter((preset) => preset.connectionId === connectionId);
  const activePreset = presets.find((preset) => preset.id === conversation?.presetId);

  // Vision is decided by the same shared rules the run enforces, so the composer can never
  // offer an attachment the main process would refuse (US-801).
  const target = connections.find((item) => item.id === connectionId);
  const model = selectedAgent ? selectedAgent.model : (settings?.activeModel ?? null);
  const vision =
    target && model
      ? checkVisionSupport(target.providerType, model)
      : { ok: false, message: 'Select a connection and model before attaching an image.' };
  const attachmentsFull = attachments.length >= IMAGE_LIMITS.maxPerMessage;
  const canAttach = ready && vision.ok && !isStreaming && !attachmentsFull;
  const attachHint = !vision.ok
    ? vision.message
    : attachmentsFull
      ? `Attach at most ${IMAGE_LIMITS.maxPerMessage} images to one message.`
      : `Attach an image (PNG, JPEG, GIF or WebP, up to ${formatBytes(IMAGE_LIMITS.maxBytes)} each).`;

  // Documents carry no provider requirement: their text is quoted into the turn, so the
  // control is offered in every chat and on every model.
  const filesFull = fileAttachments.length >= FILE_LIMITS.maxPerMessage;
  const canAttachFile = ready && !isStreaming && !filesFull;
  const fileHint = filesFull
    ? `Attach at most ${FILE_LIMITS.maxPerMessage} files to one message.`
    : `Attach a text or code file (up to ${formatBytes(FILE_LIMITS.maxBytes)} each).`;

  useEffect(() => {
    void initAgents();
  }, [initAgents]);

  // ---- Push-to-talk (US-1501) ----
  const [phase, setPhase] = useState<DictationPhase>('idle');
  const [dictationError, setDictationError] = useState<string | null>(null);
  // Whether this platform can record at all. Read once: it cannot change while the app runs.
  const [platformCanRecord] = useState(() => {
    const host = browserRecorderHost();
    return host !== null && host.preferredType() !== null;
  });
  const captureRef = useRef<MicrophoneCapture | null>(null);
  const finishRef = useRef<() => Promise<void>>(async () => {});
  const finishingRef = useRef(false);
  const openingRef = useRef(false);

  // ---- Hands-free conversation (US-1503) ----
  // Deliberately session-local: a mode that holds the microphone open should not survive a
  // restart and quietly start listening on launch.
  const [handsFree, setHandsFree] = useState(false);
  const [approvalPending, setApprovalPending] = useState(false);
  const handsFreeRef = useRef(false);
  handsFreeRef.current = handsFree;
  const emptyTurnsRef = useRef(0);
  const speakingKey = useChatStore((s) => s.speakingKey);

  const voiceEnabled = settings?.voiceInputEnabled === true;
  const voiceConnection = connections.find((item) => item.id === settings?.voiceConnectionId);
  // The same shared decision the main process re-makes, so the composer can never offer a
  // microphone the handler would refuse — or promise "on device" for an endpoint that is not.
  const dictation: TranscriptionSupport = checkTranscriptionSupport({
    enabled: voiceEnabled,
    providerType: voiceConnection?.providerType ?? null,
    connectionName: voiceConnection?.label ?? null,
    baseUrl: voiceConnection?.baseUrl ?? null,
    model: settings?.voiceModel ?? null,
    allowRemoteAudio: settings?.voiceRemoteAudioAllowed === true
  });
  const dictationReason = !dictation.ok
    ? dictation.message
    : platformCanRecord
      ? null
      : NO_MICROPHONE_API_MESSAGE;

  // The one place that decides whether the microphone may be open, so the two safety rules
  // — muted while the agent speaks, paused while a tool waits on the user — are a tested
  // decision rather than a condition scattered through this component.
  const gate = handsFreeGate({
    active: handsFree,
    supported: dictationReason === null,
    reason: dictationReason,
    approvalPending,
    speaking: speakingKey !== null,
    streaming: isStreaming,
    busy: phase === 'transcribing'
  });

  function microphone(): MicrophoneCapture {
    if (!captureRef.current) {
      captureRef.current = new MicrophoneCapture(
        browserRecorderHost(),
        (message) => {
          // The recorder ended the turn on its own at a hard limit; finish it the same way a
          // deliberate stop would, so the audio captured so far is not thrown away.
          setDictationError(message);
          void finishRef.current();
        },
        {
          host: browserLevelHost(),
          // Silence only ends a turn in hands-free mode; in push-to-talk the user decides
          // when they have finished, and a pause mid-sentence must not send for them.
          onSilence: () => {
            if (handsFreeRef.current) void finishRef.current();
          }
        }
      );
    }
    return captureRef.current;
  }

  /**
   * Leaves hands-free mode. This is the only exit, and it always closes the microphone:
   * a mode that could be switched off while capture stayed open is the failure this
   * control exists to prevent.
   */
  function exitHandsFree(): void {
    handsFreeRef.current = false;
    setHandsFree(false);
    emptyTurnsRef.current = 0;
    captureRef.current?.cancel();
    setPhase((current) => (current === 'recording' ? 'idle' : current));
  }

  /**
   * Counts a turn that produced nothing to send. A microphone that reopens forever on an
   * empty room is a runaway loop, so a short run of them stops the mode instead.
   */
  function noteEmptyTurn(): void {
    if (!handsFreeRef.current) return;
    emptyTurnsRef.current += 1;
    if (emptyTurnsRef.current < HANDS_FREE.maxEmptyTurns) return;
    exitHandsFree();
    setDictationError(
      `Hands-free stopped after ${HANDS_FREE.maxEmptyTurns} turns with nothing to send. Start it again when you are ready.`
    );
  }

  // Leaving the composer must release the microphone; an open capture with no control on
  // screen is exactly the state a recording indicator is meant to make impossible.
  useEffect(
    () => () => {
      captureRef.current?.cancel();
      captureRef.current = null;
    },
    []
  );

  async function finishDictation(): Promise<void> {
    if (finishingRef.current) return;
    finishingRef.current = true;
    setPhase('transcribing');
    // Read once, up front: the mode can be left while this turn is still in flight, and a
    // turn that started hands-free must not auto-send after the user has pressed exit.
    const auto = handsFreeRef.current;
    try {
      const audio = await microphone().stop();
      const connectionId = settings?.voiceConnectionId;
      const model = settings?.voiceModel;
      if (!audio || !connectionId || !model) {
        setDictationError(audio ? dictation.message : 'Nothing was recorded.');
        noteEmptyTurn();
        return;
      }
      const result = await api.voice.transcribe({
        connectionId,
        model,
        mediaType: audio.mediaType,
        data: audio.data,
        byteLength: audio.byteLength
      });
      if (!result.ok || !result.text) {
        setDictationError(result.message);
        noteEmptyTurn();
        return;
      }
      setDictationError(null);
      if (auto && handsFreeRef.current) {
        // The point of hands-free: the turn ends and goes without a keystroke. Awaited, so
        // the phase only returns to idle once the run has started — otherwise the loop
        // would see an open gate for an instant and reopen the microphone over the reply.
        emptyTurnsRef.current = 0;
        setText('');
        await sendMessage(result.text);
        return;
      }
      // Otherwise never auto-sent: the transcript is dropped into the box for the user to
      // read, correct and send themselves.
      setText((current) => (current.trim() ? `${current.trimEnd()} ${result.text}` : result.text));
      taRef.current?.focus();
    } catch (reason) {
      setDictationError(boundedMessage(reason));
      noteEmptyTurn();
    } finally {
      finishingRef.current = false;
      setPhase('idle');
    }
  }

  useEffect(() => {
    finishRef.current = finishDictation;
  });

  async function startDictation(): Promise<void> {
    // `openingRef` matters for the hands-free loop: `start` is awaited, so without it the
    // effect could reopen the microphone before the first attempt has set the phase.
    if (phase !== 'idle' || dictationReason || openingRef.current) return;
    openingRef.current = true;
    setDictationError(null);
    try {
      // This call is what raises the platform's own permission prompt; a refusal comes back
      // as an actionable sentence rather than a DOM exception.
      await microphone().start();
      setPhase('recording');
    } catch (reason) {
      setDictationError(boundedMessage(reason));
      setPhase('idle');
      // A refused microphone must not be retried on a loop.
      exitHandsFree();
    } finally {
      openingRef.current = false;
    }
  }

  // The hands-free loop itself: open the microphone whenever the gate allows it, and close
  // it the instant it does not. Closing is the half that carries the safety guarantee.
  useEffect(() => {
    if (!handsFree) return;
    if (gate.listen) {
      if (phase === 'idle') void startDictation();
      return;
    }
    if (phase === 'recording') {
      captureRef.current?.cancel();
      setPhase('idle');
    }
    // `startDictation` is re-created every render; the gate state is what actually changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handsFree, gate.listen, gate.state, phase]);

  // Whether a tool is waiting on the user. Polled only while hands-free is on, because it
  // is the only mode where the user may not be looking at the approvals panel.
  useEffect(() => {
    if (!handsFree) {
      setApprovalPending(false);
      return;
    }
    let alive = true;
    const check = async (): Promise<void> => {
      try {
        const approvals = await api.toolPolicy.approvals();
        if (alive) setApprovalPending(approvals.some((approval) => approval.status === 'pending'));
      } catch {
        // A failed poll must never open the gate: the last known answer stands.
      }
    };
    void check();
    const timer = setInterval(() => void check(), APPROVAL_POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [handsFree]);

  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
  }, [text]);

  const submit = () => {
    if (!text.trim() || isStreaming) return;
    void sendMessage(text);
    setText('');
  };

  return (
    <div
      className={
        compact
          ? 'border-t border-border bg-surface/40 px-2 py-2'
          : 'border-t border-border bg-surface/40 px-4 py-3'
      }
    >
      <div className="max-w-3xl mx-auto">
        <div className="panel bg-overlay p-2 transition-all focus-within:border-neon/60 focus-within:shadow-neon-sm">
          <PresetPicker
            presets={available}
            activeId={activePreset?.id ?? null}
            disabled={isStreaming}
            onSelect={(id) => void setPreset(id)}
          />
          <AttachmentList
            attachments={attachments}
            onRemove={removeAttachment}
            disabled={isStreaming}
          />
          <AttachmentList
            attachments={fileAttachments}
            onRemove={removeFileAttachment}
            disabled={isStreaming}
            icon={PaperclipIcon}
            testId="composer-file-attachments"
          />
          <div className="flex items-end gap-2">
            <button
              type="button"
              className="btn-ghost !p-2"
              title={fileHint}
              aria-label="Attach file"
              aria-describedby="acp-attach-file-hint"
              disabled={!canAttachFile}
              onClick={() => void attachFiles()}
            >
              <PaperclipIcon className="w-4 h-4" />
            </button>
            <button
              type="button"
              className="btn-ghost !p-2"
              title={attachHint}
              aria-label="Attach image"
              aria-describedby="acp-attach-hint"
              disabled={!canAttach}
              onClick={() => void attachImages()}
            >
              <ImageIcon className="w-4 h-4" />
            </button>
            <MicrophoneButton
              enabled={voiceEnabled}
              phase={phase}
              reason={
                handsFree
                  ? 'Hands-free is on. Use the hands-free control to stop.'
                  : isStreaming
                    ? 'Wait for the current reply to finish.'
                    : dictationReason
              }
              onStart={() => void startDictation()}
              onStop={() => void finishDictation()}
            />
            <HandsFreeButton
              enabled={voiceEnabled}
              active={handsFree}
              reason={dictationReason}
              onEnter={() => {
                emptyTurnsRef.current = 0;
                setDictationError(null);
                handsFreeRef.current = true;
                setHandsFree(true);
              }}
              onExit={exitHandsFree}
            />
            <textarea
              ref={taRef}
              rows={1}
              className="flex-1 resize-none px-2 py-2 text-sm text-content placeholder:text-content-faint max-h-[200px]"
              placeholder={
                ready
                  ? `Message ${selectedAgent?.name ?? 'direct chat'}...`
                  : selectedAgent
                    ? `Configure a model for ${selectedAgent.name} to start...`
                    : 'Select a connection and model to start...'
              }
              value={text}
              disabled={!ready}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  submit();
                }
              }}
            />
            {isStreaming ? (
              <button className="btn-danger" onClick={stop}>
                <StopIcon className="w-4 h-4" /> Stop
              </button>
            ) : (
              <button className="btn-primary" onClick={submit} disabled={!ready || !text.trim()}>
                <SendIcon className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>
        {attachmentError && (
          <p role="status" className="mt-1.5 px-1 text-[11px] text-red-300">
            {attachmentError}
          </p>
        )}
        {ready && !vision.ok && (
          <p role="status" className="mt-1.5 px-1 text-[11px] text-amber-300">
            {vision.message}
          </p>
        )}
        <DictationStatus
          enabled={voiceEnabled}
          phase={phase}
          reason={dictationReason}
          error={dictationError}
          destination={describeAudioDestination(dictation)}
          handsFree={gate}
        />
        <span id="acp-attach-hint" className="sr-only">
          {attachHint}
        </span>
        <span id="acp-attach-file-hint" className="sr-only">
          {fileHint}
        </span>
        {!compact && (
          <div className="text-[11px] text-content-faint mt-1.5 px-1">
            Enter to send · Shift+Enter for newline
          </div>
        )}
      </div>
    </div>
  );
}
