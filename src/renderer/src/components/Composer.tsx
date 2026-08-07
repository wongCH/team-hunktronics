import { useEffect, useRef, useState } from 'react';
import type { ChatImage } from '@shared/types';
import { IMAGE_LIMITS } from '@shared/types';
import { checkVisionSupport } from '@shared/vision';
import { useChatStore } from '@/store/useChatStore';
import { useAppStore } from '@/store/useAppStore';
import { useAgentStore } from '@/store/useAgentStore';
import { ImageIcon, SendIcon, StopIcon, XIcon } from './icons';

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
 * rendered as a text node — an image file name is attacker-chosen, so it never becomes
 * markup and never becomes a path.
 *
 * Exported so the rendering-safety test can pin that escaping directly.
 */
export function AttachmentList({
  attachments,
  onRemove,
  disabled = false
}: {
  attachments: ChatImage[];
  onRemove: (index: number) => void;
  disabled?: boolean;
}) {
  if (!attachments.length) return null;
  return (
    <ul className="flex flex-wrap gap-1.5 px-1 pb-1.5" data-testid="composer-attachments">
      {attachments.map((image, index) => (
        <li
          key={`${image.name}::${index}`}
          className="flex items-center gap-1.5 rounded-lg border border-border bg-white/[0.03] px-2 py-1 text-[11px] text-content-muted"
        >
          <ImageIcon className="h-3.5 w-3.5 shrink-0" />
          <span className="max-w-[14rem] truncate">{image.name}</span>
          <span className="text-content-faint">{formatBytes(image.byteLength)}</span>
          <button
            type="button"
            className="btn-ghost !p-0.5"
            title={`Remove ${image.name}`}
            aria-label={`Remove ${image.name}`}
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

export function Composer({ compact = false }: { compact?: boolean }) {
  const [text, setText] = useState('');
  const { sendMessage, stop, isStreaming, selectedAgentId } = useChatStore();
  const activeId = useChatStore((s) => s.activeId);
  const conversations = useChatStore((s) => s.conversations);
  const setPreset = useChatStore((s) => s.setPreset);
  const attachments = useChatStore((s) => s.attachments);
  const attachmentError = useChatStore((s) => s.attachmentError);
  const attachImages = useChatStore((s) => s.attachImages);
  const removeAttachment = useChatStore((s) => s.removeAttachment);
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

  useEffect(() => {
    void initAgents();
  }, [initAgents]);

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
          <AttachmentList
            attachments={attachments}
            onRemove={removeAttachment}
            disabled={isStreaming}
          />
          <div className="flex items-end gap-2">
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
        <span id="acp-attach-hint" className="sr-only">
          {attachHint}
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
