import { useEffect, useRef } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeHighlight from 'rehype-highlight';
import clsx from 'clsx';
import type { ChatFile, ChatImage, ChatMessage, ToolCallEvent, ToolCallStatus } from '@shared/types';
import { useChatStore } from '@/store/useChatStore';
import { useAppStore } from '@/store/useAppStore';
import { useAgentStore } from '@/store/useAgentStore';
import { getAgentIcon } from './AgentIconPicker';
import { BotIcon, ImageIcon, PaperclipIcon, SpeakerIcon, StopIcon, UserIcon } from './icons';

const TOOL_STATUS_LABEL: Record<ToolCallStatus, string> = {
  'awaiting-approval': 'Waiting for your approval',
  succeeded: 'Completed',
  failed: 'Failed',
  denied: 'Not executed'
};

const TOOL_STATUS_STYLE: Record<ToolCallStatus, string> = {
  'awaiting-approval': 'text-amber-200 border-amber-500/30 bg-amber-500/10',
  succeeded: 'text-emerald-200 border-emerald-500/30 bg-emerald-500/10',
  failed: 'text-red-300 border-red-500/30 bg-red-500/10',
  denied: 'text-content-muted border-border bg-white/[0.03]'
};

/**
 * Tool calls made during the run, shown inline so a run is never a silent black box.
 * Every field is redacted, bounded text produced by the main process and is rendered as
 * plain text, never as Markdown, so tool output can never style or impersonate the UI.
 *
 * Exported for the rendering-safety test: tool names, arguments and results are attacker
 * influenced, so their escaping is pinned rather than assumed.
 */
export function ToolCallList({ calls, compact }: { calls: ToolCallEvent[]; compact: boolean }) {
  if (!calls.length) return null;
  return (
    <div className={clsx('space-y-1.5', compact ? 'pl-9' : 'pl-11')} data-testid="tool-calls">
      {calls.map((call, index) => (
        <div
          key={call.actionId ?? `${call.serverId}::${call.tool}::${index}`}
          className={clsx('rounded-lg border px-3 py-2 text-xs', TOOL_STATUS_STYLE[call.status])}
        >
          <div className="flex items-center gap-2">
            <span className="font-mono font-medium break-all">{call.tool}</span>
            <span className="opacity-70">{TOOL_STATUS_LABEL[call.status]}</span>
          </div>
          {call.summary && (
            <p className="mt-1 whitespace-pre-wrap break-words opacity-80 line-clamp-6">
              {call.summary}
            </p>
          )}
        </div>
      ))}
    </div>
  );
}

/**
 * Attachments carried by a user turn (US-801).
 *
 * A file name is chosen by whoever produced the file, so it is shown as a plain text node,
 * never as Markdown and never as raw HTML. The payload itself is not rendered: the
 * transcript records that the turn carried attachments, not the bytes it sent.
 *
 * Exported for the rendering-safety test.
 */
export function MessageAttachments({
  images,
  files,
  compact
}: {
  images?: ChatImage[] | undefined;
  files?: ChatFile[] | undefined;
  compact: boolean;
}) {
  const attached = [
    ...(images ?? []).map((image) => ({ name: image.name, kind: 'image' as const })),
    ...(files ?? []).map((file) => ({ name: file.name, kind: 'file' as const }))
  ];
  if (!attached.length) return null;
  return (
    <div
      className={clsx('flex flex-wrap justify-end gap-1.5', compact ? 'pr-9' : 'pr-11')}
      data-testid="message-attachments"
    >
      <span className="sr-only">
        {attached.length === 1 ? '1 attachment' : `${attached.length} attachments`}
      </span>
      {attached.map((attachment, index) => (
        <span
          key={`${attachment.name}::${index}`}
          className="flex items-center gap-1.5 rounded-lg border border-border bg-white/[0.03] px-2 py-1 text-[11px] text-content-muted"
        >
          {attachment.kind === 'image' ? (
            <ImageIcon className="h-3.5 w-3.5 shrink-0" />
          ) : (
            <PaperclipIcon className="h-3.5 w-3.5 shrink-0" />
          )}
          <span className="max-w-[14rem] truncate">{attachment.name}</span>
        </span>
      ))}
    </div>
  );
}

/**
 * Read-aloud controls for the newest assistant reply (US-1502).
 *
 * Nothing here starts on its own: the block is only rendered when the user has turned
 * spoken replies on, and while something is being spoken the stop control replaces the
 * replay control so there is always one obvious way to silence the app. When the platform
 * has no on-device voice the reason is stated instead of the control failing quietly.
 *
 * Exported prop-driven so the tests can drive every state: zustand serves its *initial*
 * snapshot under `renderToStaticMarkup`, so a store-connected component cannot be.
 */
export function SpeechControls({
  enabled,
  speaking,
  notice,
  compact,
  onReplay,
  onStop
}: {
  enabled: boolean;
  speaking: boolean;
  notice: string | null;
  compact: boolean;
  onReplay: () => void;
  onStop: () => void;
}) {
  if (!enabled) return null;
  return (
    <div className={clsx(compact ? 'pl-9' : 'pl-11')} data-testid="speech-controls">
      {speaking ? (
        <button
          type="button"
          className="btn-ghost !px-2 !py-1 text-[11px] text-neon"
          aria-label="Stop reading this reply aloud"
          onClick={onStop}
        >
          <StopIcon className="h-3.5 w-3.5" /> Stop reading
        </button>
      ) : (
        <button
          type="button"
          className="btn-ghost !px-2 !py-1 text-[11px] text-content-muted"
          aria-label="Read this reply aloud"
          onClick={onReplay}
        >
          <SpeakerIcon className="h-3.5 w-3.5" /> Read aloud
        </button>
      )}
      <span role="status" className="sr-only">
        {speaking ? 'Reading the reply aloud.' : 'Not reading anything aloud.'}
      </span>
      {notice && <p className="mt-1 text-[11px] text-amber-300">{notice}</p>}
    </div>
  );
}

function Bubble({
  message,
  streaming,
  agentIcon,
  compact
}: {
  message: ChatMessage;
  streaming: boolean;
  agentIcon?: string;
  compact: boolean;
}) {
  const isUser = message.role === 'user';
  return (
    <div
      className={clsx(
        'flex',
        compact ? 'gap-2' : 'gap-3',
        isUser ? 'flex-row-reverse' : 'flex-row'
      )}
    >
      <div
        className={clsx(
          compact ? 'w-7 h-7' : 'w-8 h-8',
          'rounded-lg shrink-0 flex items-center justify-center border',
          isUser
            ? 'bg-white/5 border-border text-content-muted'
            : 'bg-neon/10 border-neon/40 text-neon shadow-neon-sm'
        )}
      >
        {isUser ? (
          <UserIcon className="w-4 h-4" />
        ) : agentIcon ? (
          <span>{agentIcon}</span>
        ) : (
          <BotIcon className="w-4 h-4" />
        )}
      </div>
      <div
        className={clsx(
          compact
            ? 'max-w-[85%] rounded-lg px-3 py-2 text-xs'
            : 'max-w-[75%] rounded-2xl px-4 py-3 text-sm',
          'leading-relaxed',
          isUser
            ? 'bg-white/[0.04] border border-border text-content'
            : 'bg-surface border border-border text-content'
        )}
      >
        {message.content === '' && streaming ? (
          <span className="inline-block w-2 h-4 bg-neon animate-blink align-middle" />
        ) : (
          <div className="prose-acp">
            <Markdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeHighlight]}>
              {message.content}
            </Markdown>
            {streaming && (
              <span className="inline-block w-2 h-4 ml-0.5 bg-neon animate-blink align-middle" />
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function Welcome({ compact }: { compact: boolean }) {
  const setPage = useAppStore((s) => s.setPage);
  const hasConnections = useAppStore((s) => s.connections.length > 0);
  const selectedAgentId = useChatStore((state) => state.selectedAgentId);
  const selectedAgent = useAgentStore((state) =>
    state.agents.find((agent) => agent.id === selectedAgentId && !agent.archived)
  );
  return (
    <div
      className={clsx(
        'h-full flex flex-col items-center justify-center text-center',
        compact ? 'px-4' : 'px-6'
      )}
    >
      <div
        className={clsx(
          'bg-neon/10 border border-neon/40 shadow-neon flex items-center justify-center',
          compact ? 'w-10 h-10 rounded-lg mb-2' : 'w-16 h-16 rounded-2xl mb-5'
        )}
      >
        <span className={clsx('text-neon neon-text', compact ? 'text-lg' : 'text-2xl')}>
          {selectedAgent ? getAgentIcon(selectedAgent.icon, selectedAgent.role) : '◈'}
        </span>
      </div>
      <h1 className={clsx('font-semibold', compact ? 'text-sm mb-1' : 'text-xl mb-2')}>
        {selectedAgent ? selectedAgent.name : 'Agent Control Panel'}
      </h1>
      <p className={clsx('text-content-muted max-w-md', compact ? 'text-xs mb-2' : 'text-sm mb-6')}>
        {selectedAgent
          ? `Start a direct conversation with your ${selectedAgent.title}.`
          : 'Chat across local and cloud LLM backends from one place. Your API keys are encrypted with your OS keychain and never leave this machine.'}
      </p>
      {!hasConnections && (
        <button className="btn-primary" onClick={() => setPage('settings')}>
          Connect your first backend
        </button>
      )}
    </div>
  );
}

export function MessageList({ compact = false }: { compact?: boolean }) {
  const { conversations, activeId, isStreaming, streamConversationId } = useChatStore();
  const toolCalls = useChatStore((state) => (activeId ? (state.toolActivity[activeId] ?? []) : []));
  const speakingKey = useChatStore((state) => state.speakingKey);
  const speechNotice = useChatStore((state) => state.speechNotice);
  const speakMessage = useChatStore((state) => state.speakMessage);
  const stopSpeaking = useChatStore((state) => state.stopSpeaking);
  const speakRepliesEnabled = useAppStore((state) => state.settings?.speakRepliesEnabled === true);
  const conv = conversations.find((c) => c.id === activeId);
  const agent = useAgentStore((state) =>
    state.agents.find((candidate) => candidate.id === conv?.agentId && !candidate.archived)
  );
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [conv?.messages]);

  // Leaving the transcript silences it: sound that outlives the screen it came from is a
  // surprise, and the stop control is no longer on screen to be pressed.
  useEffect(() => stopSpeaking, [stopSpeaking]);

  if (!conv || conv.messages.length === 0) return <Welcome compact={compact} />;

  return (
    <div className="h-full overflow-y-auto">
      <div
        className={clsx(
          'max-w-3xl mx-auto',
          compact ? 'px-3 py-3 space-y-3' : 'px-6 py-6 space-y-5'
        )}
      >
        {conv.messages.map((m, i) => {
          const isLast = i === conv.messages.length - 1;
          const streaming =
            isStreaming && streamConversationId === conv.id && isLast && m.role === 'assistant';
          return (
            <div key={i} className={clsx(compact ? 'space-y-2' : 'space-y-3')}>
              {isLast && m.role === 'assistant' && (
                <ToolCallList calls={toolCalls} compact={compact} />
              )}
              <MessageAttachments images={m.images} files={m.files} compact={compact} />
              <Bubble
                message={m}
                streaming={streaming}
                agentIcon={agent ? getAgentIcon(agent.icon, agent.role) : undefined}
                compact={compact}
              />
              {isLast && m.role === 'assistant' && m.content.trim() !== '' && (
                <SpeechControls
                  enabled={speakRepliesEnabled}
                  speaking={speakingKey !== null}
                  notice={speechNotice}
                  compact={compact}
                  onReplay={() => speakMessage(i)}
                  onStop={stopSpeaking}
                />
              )}
            </div>
          );
        })}
        <div ref={bottomRef} />
      </div>
    </div>
  );
}
