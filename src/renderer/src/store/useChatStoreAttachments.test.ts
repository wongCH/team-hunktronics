import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatImage, Conversation } from '@shared/types';
import { IMAGE_LIMITS } from '@shared/types';

const mocks = vi.hoisted(() => ({
  attach: vi.fn(),
  startRun: vi.fn(),
  saveConversation: vi.fn(),
  listConversations: vi.fn()
}));

vi.mock('@/lib/api', () => ({
  api: {
    images: { attach: mocks.attach },
    runs: { start: mocks.startRun, cancel: vi.fn(), onEvent: vi.fn(() => () => {}) },
    conversations: { save: mocks.saveConversation, list: mocks.listConversations }
  }
}));

import { useAgentStore } from './useAgentStore';
import { useAppStore } from './useAppStore';
import {
  MAX_ATTACH_ERROR_CHARS,
  boundedMessage,
  preserveAttachments,
  toAttachmentSummary,
  useChatStore
} from './useChatStore';

/**
 * Backlog coverage: US-801 composer wiring.
 *
 * The renderer never reads a file and never holds a filesystem path — it asks the main
 * process to open its own dialog and stages whatever comes back. These pin that contract,
 * that an image can be dropped before the turn is sent, and that a failed attachment
 * surfaces as a bounded string rather than whatever the OS threw.
 */

function image(patch: Partial<ChatImage> = {}): ChatImage {
  return { mediaType: 'image/png', data: 'AAAA', byteLength: 1024, name: 'a.png', ...patch };
}

function conversation(patch: Partial<Conversation> = {}): Conversation {
  return {
    id: 'conversation-1',
    title: 'Chat',
    agentId: null,
    connectionId: 'connection-1',
    model: 'gpt-4o',
    messages: [],
    createdAt: 1,
    updatedAt: 1,
    ...patch
  };
}

beforeEach(() => {
  mocks.attach.mockReset().mockResolvedValue([]);
  mocks.saveConversation.mockReset().mockResolvedValue([]);
  mocks.listConversations.mockReset().mockResolvedValue([]);
  mocks.startRun.mockReset().mockResolvedValue({ id: 'run-1', streamId: 'stream-1' });
  useAgentStore.setState({ agents: [], loaded: true });
  useAppStore.setState({
    settings: {
      theme: 'indigo-nebula',
      experimentalCopilot: false,
      activeConnectionId: 'connection-1',
      activeModel: 'gpt-4o',
      llmWikiPath: null,
      githubClientId: '',
      autoUpdateEnabled: false,
      speakRepliesEnabled: false,
      speechVoiceUri: null,
      speechRate: 1,
      speechLang: null,
      speechEngine: 'system',
      speechConnectionId: null,
      speechModel: null,
      voiceInputEnabled: false,
      voiceConnectionId: null,
      voiceModel: null,
      voiceRemoteAudioAllowed: false,
      backgroundSchedulesEnabled: false,
      onboardingCompletedAt: null
    }
  });
  useChatStore.setState({
    conversations: [conversation()],
    activeId: 'conversation-1',
    selectedAgentId: null,
    isStreaming: false,
    streamId: null,
    runId: null,
    pendingRunKey: null,
    streamConversationId: null,
    toolActivity: {},
    attachments: [],
    attachmentError: null,
    error: null,
    initialized: true
  });
});

describe('image attachments in the chat store (US-801)', () => {
  it('asks the main process to open the dialog and stages what it returns', async () => {
    mocks.attach.mockResolvedValue([image({ name: 'one.png' }), image({ name: 'two.png' })]);

    await useChatStore.getState().attachImages();

    // The only argument is how many images are already staged; no path is ever passed.
    expect(mocks.attach).toHaveBeenCalledWith(0);
    expect(useChatStore.getState().attachments.map((item) => item.name)).toEqual([
      'one.png',
      'two.png'
    ]);
    expect(useChatStore.getState().attachmentError).toBeNull();
  });

  it('tells the main process how many images are already staged', async () => {
    useChatStore.setState({ attachments: [image()] });

    await useChatStore.getState().attachImages();

    expect(mocks.attach).toHaveBeenCalledWith(1);
  });

  it('never stages more images than one message may carry', async () => {
    mocks.attach.mockResolvedValue(
      Array.from({ length: IMAGE_LIMITS.maxPerMessage + 3 }, (_, index) =>
        image({ name: `n-${index}.png` })
      )
    );

    await useChatStore.getState().attachImages();

    expect(useChatStore.getState().attachments).toHaveLength(IMAGE_LIMITS.maxPerMessage);
  });

  it('refuses to open the dialog once the per-message cap is reached', async () => {
    useChatStore.setState({
      attachments: Array.from({ length: IMAGE_LIMITS.maxPerMessage }, () => image())
    });

    await useChatStore.getState().attachImages();

    expect(mocks.attach).not.toHaveBeenCalled();
    expect(useChatStore.getState().attachmentError).toContain(`${IMAGE_LIMITS.maxPerMessage}`);
  });

  it('leaves the staged list alone when the user cancels the dialog', async () => {
    useChatStore.setState({ attachments: [image({ name: 'kept.png' })] });

    await useChatStore.getState().attachImages();

    expect(useChatStore.getState().attachments.map((item) => item.name)).toEqual(['kept.png']);
  });

  it('surfaces a rejected attachment as a bounded message', async () => {
    mocks.attach.mockRejectedValue(new Error('x'.repeat(5_000)));

    await useChatStore.getState().attachImages();

    const message = useChatStore.getState().attachmentError ?? '';
    expect(message.length).toBeLessThanOrEqual(MAX_ATTACH_ERROR_CHARS + 1);
    expect(useChatStore.getState().attachments).toEqual([]);
  });

  it('removes one attachment before the message is sent', () => {
    useChatStore.setState({
      attachments: [image({ name: 'keep.png' }), image({ name: 'drop.png' })]
    });

    useChatStore.getState().removeAttachment(1);

    expect(useChatStore.getState().attachments.map((item) => item.name)).toEqual(['keep.png']);
  });

  it('clears every staged attachment on request', () => {
    useChatStore.setState({ attachments: [image(), image()] });
    useChatStore.getState().clearAttachments();
    expect(useChatStore.getState().attachments).toEqual([]);
  });

  it('sends staged images with the run and then drops the bytes', async () => {
    const staged = [image({ name: 'sent.png', data: 'QUJD' })];
    useChatStore.setState({ attachments: staged });

    await useChatStore.getState().sendMessage('look at this');

    expect(mocks.startRun).toHaveBeenCalledWith(expect.objectContaining({ images: staged }));
    expect(useChatStore.getState().attachments).toEqual([]);

    const sent = useChatStore
      .getState()
      .conversations.find((item) => item.id === 'conversation-1')
      ?.messages.find((message) => message.role === 'user');
    expect(sent?.images?.map((item) => item.name)).toEqual(['sent.png']);
    // The transcript keeps the name, never the payload.
    expect(sent?.images?.[0].data).toBe('');
  });

  it('omits the images key entirely when nothing is attached', async () => {
    await useChatStore.getState().sendMessage('plain text');

    expect(mocks.startRun).toHaveBeenCalledTimes(1);
    expect(mocks.startRun.mock.calls[0][0]).not.toHaveProperty('images');
  });

  it('keeps the attachment summary when the conversation list is re-read', () => {
    const previous = [
      conversation({
        messages: [
          { role: 'user', content: 'hi', images: [toAttachmentSummary(image({ name: 'x.png' }))] },
          { role: 'assistant', content: 'hello' }
        ]
      })
    ];
    const reloaded = [
      conversation({
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: 'hello' }
        ]
      })
    ];

    const merged = preserveAttachments(previous, reloaded);

    expect(merged[0].messages[0].images?.map((item) => item.name)).toEqual(['x.png']);
    expect(merged[0].messages[1].images).toBeUndefined();
  });

  it('bounds and collapses any message it is given', () => {
    expect(boundedMessage(new Error('  a\n\nb  '))).toBe('a b');
    expect(boundedMessage('')).toMatch(/could not be read/);
    expect(boundedMessage('y'.repeat(1_000))).toHaveLength(MAX_ATTACH_ERROR_CHARS + 1);
  });
});
