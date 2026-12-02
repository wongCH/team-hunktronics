import { create } from 'zustand';
import type {
  AppSettings,
  ChatFile,
  ChatImage,
  ChatMessage,
  Conversation,
  ToolCallEvent
} from '@shared/types';
import { FILE_LIMITS, IMAGE_LIMITS } from '@shared/types';
import { SPEECH_RATE } from '@shared/voice';
import { api } from '@/lib/api';
import { getReplySpeaker, selectSpeechEngine, type SpeakOptions } from '@/lib/speech';
import { useAppStore } from './useAppStore';
import { useAgentStore } from './useAgentStore';

/** Upper bound on the tool rows kept for one run, so a loop cannot grow the store. */
const MAX_TOOL_ACTIVITY = 32;

/** Shown when a replay is asked for while spoken replies are switched off. */
export const SPEECH_DISABLED_NOTICE =
  'Reading replies aloud is off. Turn it on in Settings → Voice.';

/**
 * Which voice, rate and language one reply is read in (US-1502).
 *
 * A per-agent voice wins over the global choice, so two agents can be told apart by ear;
 * everything else follows Settings. Pure so the precedence is pinned by a test rather than
 * inferred from a component.
 */
export function resolveSpeechOptions(
  settings: AppSettings | null | undefined,
  agentVoiceUri: string | null | undefined
): SpeakOptions {
  return {
    voiceUri: agentVoiceUri ?? settings?.speechVoiceUri ?? null,
    rate: settings?.speechRate ?? SPEECH_RATE.default,
    lang: settings?.speechLang ?? null
  };
}

/** Longest message shown for a failed attachment, so a provider or OS error cannot flood the UI. */
export const MAX_ATTACH_ERROR_CHARS = 300;

/**
 * Bounds any thrown message before it reaches the transcript. Main-process errors are
 * already redacted, but the renderer must not assume that of every rejection it sees.
 */
export function boundedMessage(reason: unknown): string {
  const raw = reason instanceof Error ? reason.message : String(reason ?? '');
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return 'The attachment could not be read.';
  return collapsed.length > MAX_ATTACH_ERROR_CHARS
    ? `${collapsed.slice(0, MAX_ATTACH_ERROR_CHARS)}…`
    : collapsed;
}

/**
 * Drops the base64 payload once a run has taken it. The transcript only ever shows the
 * name and size, so keeping megabytes of image data alive in the store would buy nothing.
 */
export function toAttachmentSummary(image: ChatImage): ChatImage {
  return { ...image, data: '' };
}

/** Drops a document's text once a run has taken it; the transcript only shows name and size. */
export function toFileSummary(file: ChatFile): ChatFile {
  return { ...file, text: '' };
}

/**
 * Re-applies locally known attachment summaries after the authoritative conversation list
 * is re-read from the main process. Image bytes are deliberately never persisted, so the
 * reloaded messages carry no `images`; without this the attachment chips would vanish the
 * moment a reply finished.
 */
export function preserveAttachments(
  previous: readonly Conversation[],
  next: Conversation[]
): Conversation[] {
  return next.map((conversation) => {
    const before = previous.find((item) => item.id === conversation.id);
    if (!before?.messages.some((message) => message.images?.length || message.files?.length)) {
      return conversation;
    }
    return {
      ...conversation,
      messages: conversation.messages.map((message, index) => {
        const images = before.messages[index]?.images;
        const files = before.messages[index]?.files;
        const restored = {
          ...(images?.length && !message.images?.length ? { images } : {}),
          ...(files?.length && !message.files?.length ? { files } : {})
        };
        return Object.keys(restored).length ? { ...message, ...restored } : message;
      })
    };
  });
}

/**
 * Merge a tool event into the live list. The main process emits one row per lifecycle
 * step (`awaiting-approval` then `succeeded`/`failed`), all sharing an `actionId`, so the
 * row is replaced in place rather than appended. Everything here is redacted display data
 * produced by the main process and is only ever rendered as text.
 */
export function mergeToolActivity(
  current: readonly ToolCallEvent[],
  incoming: ToolCallEvent
): ToolCallEvent[] {
  const key = (call: ToolCallEvent): string =>
    call.actionId ? `action:${call.actionId}` : `pair:${call.serverId}::${call.tool}`;
  const index = current.findIndex((call) => key(call) === key(incoming));
  if (index >= 0) {
    const next = [...current];
    next[index] = { ...current[index], ...incoming };
    return next;
  }
  return [...current, incoming].slice(-MAX_TOOL_ACTIVITY);
}

function makeConversation(): Conversation {
  const now = Date.now();
  return {
    id: crypto.randomUUID(),
    title: 'New chat',
    agentId: null,
    connectionId: null,
    model: null,
    messages: [],
    createdAt: now,
    updatedAt: now
  };
}

interface ChatState {
  conversations: Conversation[];
  activeId: string | null;
  selectedAgentId: string | null;
  isStreaming: boolean;
  streamId: string | null;
  runId: string | null;
  pendingRunKey: string | null;
  streamConversationId: string | null;
  /** Tool calls made during the current run, keyed by conversation id (US-901). */
  toolActivity: Record<string, ToolCallEvent[]>;
  /**
   * Images staged for the next turn (US-801). Every entry was produced by the main process
   * from a file the user chose in the Electron dialog; the renderer never reads a file and
   * never holds a filesystem path.
   */
  attachments: ChatImage[];
  /**
   * Documents staged for the next turn. Like images, every entry was produced by the main
   * process from a file the user chose in the Electron dialog; the renderer never reads a
   * file and never holds a filesystem path. Unlike images these need no vision support, so
   * they are offered in every chat.
   */
  fileAttachments: ChatFile[];
  /** Bounded reason the last attachment attempt failed, shown next to the composer. */
  attachmentError: string | null;
  /**
   * What is being read aloud right now (US-1502), or null when the app is silent. Also the
   * only thing that puts a stop control on screen, so it is never possible to be speaking
   * without an obvious way to stop.
   */
  speakingKey: string | null;
  /** Why nothing was read aloud, shown next to the replay control. */
  speechNotice: string | null;
  error: string | null;
  initialized: boolean;

  init: () => Promise<void>;
  newConversation: () => Promise<void>;
  clearConversation: () => Promise<void>;
  openAgentConversation: (agentId: string) => Promise<void>;
  selectConversation: (id: string) => void;
  selectAgent: (id: string | null) => Promise<void>;
  deleteConversation: (id: string) => Promise<void>;
  /** Chooses the prompt preset the active conversation runs under; `null` clears it. */
  setPreset: (presetId: string | null) => Promise<void>;
  /** Opens the main-process file dialog and stages whatever it returns (US-801). */
  attachImages: () => Promise<void>;
  /** Opens the main-process file dialog and stages the documents it returns. */
  attachFiles: () => Promise<void>;
  /** Removes one staged attachment before the message is sent. */
  removeAttachment: (index: number) => void;
  /** Removes one staged document before the message is sent. */
  removeFileAttachment: (index: number) => void;
  clearAttachments: () => void;
  sendMessage: (text: string) => Promise<void>;
  stop: () => void;
  /** Reads one finished assistant message aloud from the beginning (US-1502). */
  speakMessage: (index: number) => void;
  /** Silences the app immediately, whatever is speaking. */
  stopSpeaking: () => void;
}

function patchConversation(
  list: Conversation[],
  id: string,
  fn: (c: Conversation) => Conversation
): Conversation[] {
  return list.map((c) => (c.id === id ? fn(c) : c));
}

export function findDirectAgentConversation(
  conversations: Conversation[],
  agentId: string
): Conversation | undefined {
  return (
    conversations.find(
      (conversation) => conversation.agentId === agentId && conversation.threadType === 'direct'
    ) ??
    conversations.find(
      (conversation) =>
        conversation.agentId === agentId &&
        conversation.threadType !== 'delegated' &&
        // A team heartbeat thread is machine traffic, not a person's conversation.
        conversation.threadType !== 'heartbeat' &&
        !conversation.title.startsWith('Delegated: ')
    )
  );
}

export const useChatStore = create<ChatState>((set, get) => ({
  conversations: [],
  activeId: null,
  selectedAgentId: null,
  isStreaming: false,
  streamId: null,
  runId: null,
  pendingRunKey: null,
  streamConversationId: null,
  toolActivity: {},
  attachments: [],
  fileAttachments: [],
  attachmentError: null,
  speakingKey: null,
  speechNotice: null,
  error: null,
  initialized: false,

  init: async () => {
    if (get().initialized) return;
    const conversations = await api.conversations.list();
    set({
      conversations,
      activeId: conversations[0]?.id ?? null,
      selectedAgentId: conversations[0]?.agentId ?? null,
      initialized: true
    });

    api.runs.onEvent((event) => {
      const state = get();
      const matches =
        event.run.id === state.runId || event.run.idempotencyKey === state.pendingRunKey;
      if (!matches) return;

      /**
       * Speaks the reply that just grew (US-1502).
       *
       * Only the assistant message the user can see is ever handed over — tool output and
       * assembled system context never pass through here — and the opt-in is re-read on
       * every chunk, so switching it off mid-reply stops the reply.
       */
      const speakReply = (conversationId: string, final: boolean): void => {
        const app = useAppStore.getState();
        selectSpeechEngine(app.settings?.speechEngine ?? 'system');
        const speaker = getReplySpeaker();
        const conversation = get().conversations.find((item) => item.id === conversationId);
        const last = conversation?.messages[conversation.messages.length - 1];
        if (conversation && last?.role === 'assistant') {
          const agent = conversation.agentId
            ? useAgentStore.getState().agents.find((item) => item.id === conversation.agentId)
            : undefined;
          speaker.push({
            key: `${conversation.id}:stream`,
            raw: last.content,
            final,
            enabled: app.settings?.speakRepliesEnabled === true,
            options: resolveSpeechOptions(app.settings, agent?.voiceUri),
            onIdle: () => set({ speakingKey: null })
          });
        }
        if (get().speakingKey !== speaker.key) set({ speakingKey: speaker.key });
      };

      if (event.type === 'chunk' && event.delta) {
        set({
          runId: event.run.id,
          streamId: event.run.streamId,
          conversations: patchConversation(state.conversations, event.run.conversationId, (c) => {
            const messages = [...c.messages];
            const last = messages[messages.length - 1];
            if (last?.role === 'assistant') {
              messages[messages.length - 1] = { ...last, content: last.content + event.delta };
            }
            return { ...c, messages, updatedAt: Date.now() };
          })
        });
        speakReply(event.run.conversationId, false);
        return;
      }

      if (event.type === 'tool') {
        const conversationId = event.run.conversationId;
        set({
          runId: event.run.id,
          streamId: event.run.streamId,
          toolActivity: {
            ...state.toolActivity,
            [conversationId]: mergeToolActivity(
              state.toolActivity[conversationId] ?? [],
              event.call
            )
          }
        });
        return;
      }

      if (
        event.type === 'state' &&
        ['completed', 'failed', 'cancelled'].includes(event.run.status)
      ) {
        // A cancelled or failed run stops instantly; a completed one is allowed to finish
        // the sentence it was already reading.
        if (event.run.status === 'completed') speakReply(event.run.conversationId, true);
        else {
          getReplySpeaker().stop();
          set({ speakingKey: null });
        }
        set({
          error: event.run.status === 'failed' ? event.run.error : null,
          isStreaming: false,
          streamId: null,
          runId: null,
          pendingRunKey: null,
          streamConversationId: null
        });
        void api.conversations.list().then((conversations) =>
          set((current) => ({
            conversations: preserveAttachments(current.conversations, conversations)
          }))
        );
        return;
      }

      set({ runId: event.run.id, streamId: event.run.streamId });
    });
  },

  newConversation: async () => {
    if (get().isStreaming) return;
    get().stopSpeaking();
    const conv = makeConversation();
    try {
      const conversations = await api.conversations.save(conv);
      set({
        conversations,
        activeId: conv.id,
        selectedAgentId: null,
        error: null
      });
    } catch (reason) {
      set({ error: (reason as Error).message });
    }
  },

  clearConversation: async () => {
    const { activeId, conversations, isStreaming } = get();
    if (!activeId || isStreaming) return;
    get().stopSpeaking();
    const conversation = conversations.find((item) => item.id === activeId);
    if (!conversation || conversation.messages.length === 0) return;

    const cleared: Conversation = {
      ...conversation,
      title: conversation.agentId ? conversation.title : 'New chat',
      messages: [],
      updatedAt: Date.now()
    };
    try {
      const next = await api.conversations.save(cleared);
      set({ conversations: next, error: null });
    } catch (reason) {
      set({ error: (reason as Error).message });
    }
  },

  openAgentConversation: async (agentId) => {
    get().stopSpeaking();
    const existing = findDirectAgentConversation(get().conversations, agentId);
    if (existing) {
      set({ activeId: existing.id, selectedAgentId: agentId, error: null });
      return;
    }
    const agent = useAgentStore
      .getState()
      .agents.find((candidate) => candidate.id === agentId && !candidate.archived);
    if (!agent) {
      set({ error: 'The selected agent is no longer available.' });
      return;
    }
    const conversation: Conversation = {
      ...makeConversation(),
      title: agent.name,
      threadType: 'direct',
      agentId: agent.id,
      connectionId: agent.connectionId,
      model: agent.model
    };
    set((state) => ({
      conversations: [conversation, ...state.conversations],
      activeId: conversation.id,
      selectedAgentId: agent.id,
      error: null
    }));
    await api.conversations.save(conversation);
  },

  selectConversation: (id) => {
    // Moving to another conversation must silence whatever the last one was saying.
    get().stopSpeaking();
    const conversation = get().conversations.find((item) => item.id === id);
    set({ activeId: id, selectedAgentId: conversation?.agentId ?? null, error: null });
  },

  selectAgent: async (id) => {
    let activeId = get().activeId;
    if (!activeId) {
      const conversation = { ...makeConversation(), agentId: id };
      set((state) => ({
        conversations: [conversation, ...state.conversations],
        activeId: conversation.id,
        selectedAgentId: id,
        error: null
      }));
      await api.conversations.save(conversation);
      return;
    }
    const conversation = get().conversations.find((item) => item.id === activeId);
    if (!conversation) return;
    const updated = { ...conversation, agentId: id, updatedAt: Date.now() };
    set((state) => ({
      conversations: patchConversation(state.conversations, activeId!, () => updated),
      selectedAgentId: id,
      error: null
    }));
    await api.conversations.save(updated);
  },

  deleteConversation: async (id) => {
    get().stopSpeaking();
    const conversations = await api.conversations.delete(id);
    set((s) => ({
      conversations,
      activeId: s.activeId === id ? (conversations[0]?.id ?? null) : s.activeId,
      selectedAgentId: s.activeId === id ? (conversations[0]?.agentId ?? null) : s.selectedAgentId
    }));
  },

  setPreset: async (presetId) => {
    const { activeId } = get();
    if (!activeId) return;
    try {
      // The main process owns the rule that a preset must match the conversation's
      // connection, so the authoritative list comes back from the handler.
      const conversations = await api.conversations.setPreset(activeId, presetId);
      set({ conversations, error: null });
    } catch (reason) {
      set({ error: (reason as Error).message });
    }
  },

  attachImages: async () => {
    const { attachments, isStreaming } = get();
    if (isStreaming) return;
    if (attachments.length >= IMAGE_LIMITS.maxPerMessage) {
      set({
        attachmentError: `Attach at most ${IMAGE_LIMITS.maxPerMessage} images to one message.`
      });
      return;
    }
    try {
      // The main process owns the dialog, the magic-byte check and the size caps; the
      // renderer only says how many images are already staged.
      const picked = await api.images.attach(attachments.length);
      if (!picked.length) return;
      set((state) => ({
        attachments: [...state.attachments, ...picked].slice(0, IMAGE_LIMITS.maxPerMessage),
        attachmentError: null
      }));
    } catch (reason) {
      set({ attachmentError: boundedMessage(reason) });
    }
  },

  removeAttachment: (index) => {
    set((state) => ({
      attachments: state.attachments.filter((_, position) => position !== index),
      attachmentError: null
    }));
  },

  attachFiles: async () => {
    const { fileAttachments, isStreaming } = get();
    if (isStreaming) return;
    if (fileAttachments.length >= FILE_LIMITS.maxPerMessage) {
      set({ attachmentError: `Attach at most ${FILE_LIMITS.maxPerMessage} files to one message.` });
      return;
    }
    try {
      // The main process owns the dialog, the text check and the size caps; the renderer
      // only says how many files are already staged.
      const picked = await api.files.attach(fileAttachments.length);
      if (!picked.length) return;
      set((state) => ({
        fileAttachments: [...state.fileAttachments, ...picked].slice(0, FILE_LIMITS.maxPerMessage),
        attachmentError: null
      }));
    } catch (reason) {
      set({ attachmentError: boundedMessage(reason) });
    }
  },

  removeFileAttachment: (index) => {
    set((state) => ({
      fileAttachments: state.fileAttachments.filter((_, position) => position !== index),
      attachmentError: null
    }));
  },

  clearAttachments: () => set({ attachments: [], fileAttachments: [], attachmentError: null }),

  sendMessage: async (text) => {
    const content = text.trim();
    if (!content || get().isStreaming) return;
    // A new turn supersedes the last reply: stop reading it before this one starts.
    get().stopSpeaking();

    const app = useAppStore.getState();
    const selectedAgentId = get().selectedAgentId;
    const selectedAgent = selectedAgentId
      ? useAgentStore
          .getState()
          .agents.find((agent) => agent.id === selectedAgentId && !agent.archived)
      : undefined;
    if (selectedAgentId && !selectedAgent) {
      set({ error: 'The selected agent is no longer available.' });
      return;
    }
    const connectionId = selectedAgent
      ? selectedAgent.connectionId
      : (app.settings?.activeConnectionId ?? null);
    const model = selectedAgent ? selectedAgent.model : (app.settings?.activeModel ?? null);
    if (!connectionId || !model) {
      set({
        error: selectedAgent
          ? `Configure a connection and model for ${selectedAgent.name} first.`
          : 'Select a connection and model first.'
      });
      return;
    }

    // Ensure there is an active conversation.
    let activeId = get().activeId;
    if (!activeId) {
      const conv = makeConversation();
      set((s) => ({ conversations: [conv, ...s.conversations], activeId: conv.id }));
      await api.conversations.save(conv);
      activeId = conv.id;
    }

    const images = get().attachments;
    const files = get().fileAttachments;
    const userMsg: ChatMessage = {
      role: 'user',
      content,
      ...(images.length ? { images: images.map(toAttachmentSummary) } : {}),
      ...(files.length ? { files: files.map(toFileSummary) } : {})
    };
    const current = get().conversations.find((c) => c.id === activeId)!;
    set((s) => ({
      error: null,
      toolActivity: { ...s.toolActivity, [activeId!]: [] },
      conversations: patchConversation(s.conversations, activeId!, (c) => ({
        ...c,
        title: c.messages.length === 0 && !c.agentId ? content.slice(0, 48) : c.title,
        agentId: selectedAgent?.id ?? null,
        connectionId,
        model,
        messages: [...current.messages, userMsg, { role: 'assistant', content: '' }],
        updatedAt: Date.now()
      }))
    }));

    try {
      const idempotencyKey = crypto.randomUUID();
      set({
        isStreaming: true,
        pendingRunKey: idempotencyKey,
        streamConversationId: activeId
      });
      const run = await api.runs.start({
        conversationId: activeId,
        userContent: content,
        agentId: selectedAgent?.id,
        idempotencyKey,
        ...(images.length ? { images } : {}),
        ...(files.length ? { files } : {})
      });
      // The bytes are the run's now; only the display summary stays in the transcript.
      set({ attachments: [], fileAttachments: [], attachmentError: null });
      if (get().pendingRunKey === idempotencyKey) {
        set({ runId: run.id, streamId: run.streamId });
      }
    } catch (err) {
      set({
        error: boundedMessage(err),
        isStreaming: false,
        streamId: null,
        runId: null,
        pendingRunKey: null,
        streamConversationId: null
      });
    }
  },

  stop: () => {
    const { runId } = get();
    if (runId) void api.runs.cancel(runId);
  },

  speakMessage: (index) => {
    const { activeId, conversations } = get();
    const conversation = conversations.find((item) => item.id === activeId);
    const message = conversation?.messages[index];
    // Only a finished assistant turn the user can already read is ever spoken.
    if (!conversation || message?.role !== 'assistant' || !message.content.trim()) return;

    const app = useAppStore.getState();
    selectSpeechEngine(app.settings?.speechEngine ?? 'system');
    const speaker = getReplySpeaker();
    if (app.settings?.speakRepliesEnabled !== true) {
      set({ speechNotice: SPEECH_DISABLED_NOTICE });
      return;
    }
    const reason = speaker.unavailableReason();
    if (reason) {
      set({ speechNotice: reason });
      return;
    }
    const agent = conversation.agentId
      ? useAgentStore.getState().agents.find((item) => item.id === conversation.agentId)
      : undefined;
    speaker.replay({
      key: `${conversation.id}:${index}`,
      text: message.content,
      enabled: true,
      options: resolveSpeechOptions(app.settings, agent?.voiceUri),
      onIdle: () => set({ speakingKey: null })
    });
    set({ speakingKey: speaker.key, speechNotice: null });
  },

  stopSpeaking: () => {
    getReplySpeaker().stop();
    set({ speakingKey: null });
  }
}));
