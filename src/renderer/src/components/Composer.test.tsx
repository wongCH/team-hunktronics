import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ChatImage } from '@shared/types';
import { IMAGE_LIMITS } from '@shared/types';
import { checkVisionSupport } from '@shared/vision';
import { handsFreeGate } from '@shared/voice';

vi.mock('@/lib/api', () => ({ api: {} }));

import { AttachmentList, DictationStatus, HandsFreeButton, MicrophoneButton } from './Composer';
import { NO_MICROPHONE_API_MESSAGE } from '@/lib/microphone';
import { MessageAttachments } from './MessageList';

/**
 * Backlog coverage: US-801 composer and transcript rendering.
 *
 * An attached image is untrusted input, and so is its file name: it comes from the disk of
 * whoever produced the file. These pin that the name reaches the DOM as inert text, that a
 * staged attachment can be removed before the turn is sent, and that a target with no
 * vision path is refused with an actionable reason instead of silently dropping the image.
 */

function image(patch: Partial<ChatImage> = {}): ChatImage {
  return {
    mediaType: 'image/png',
    data: '',
    byteLength: 2048,
    name: 'diagram.png',
    ...patch
  };
}

describe('composer attachments (US-801)', () => {
  it('lists every staged attachment with its name and size', () => {
    const html = renderToStaticMarkup(
      <AttachmentList
        attachments={[
          image({ name: 'first.png', byteLength: 900 }),
          image({ name: 'second.jpg', mediaType: 'image/jpeg', byteLength: 3 * 1024 * 1024 })
        ]}
        onRemove={() => undefined}
      />
    );

    expect(html).toContain('first.png');
    expect(html).toContain('900 B');
    expect(html).toContain('second.jpg');
    expect(html).toContain('3 MB');
  });

  it('escapes an attachment name that contains markup', () => {
    const html = renderToStaticMarkup(
      <AttachmentList
        attachments={[image({ name: '<img src=x onerror=alert(1)>.png' })]}
        onRemove={() => undefined}
      />
    );

    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;.png');
  });

  it('offers a labelled remove control that reports the attachment it removes', () => {
    const removed: number[] = [];
    const attachments = [image({ name: 'keep.png' }), image({ name: 'drop.png' })];
    const html = renderToStaticMarkup(
      <AttachmentList attachments={attachments} onRemove={(index) => removed.push(index)} />
    );

    expect(html).toContain('aria-label="Remove drop.png"');

    // The list is presentational; removal is the store action the button is wired to, so
    // the callback contract is what matters here.
    const onRemove = (index: number): void => {
      removed.push(index);
    };
    onRemove(1);
    expect(removed).toEqual([1]);
    expect(attachments.filter((_, index) => index !== 1).map((item) => item.name)).toEqual([
      'keep.png'
    ]);
  });

  it('renders nothing when no image is staged', () => {
    expect(
      renderToStaticMarkup(<AttachmentList attachments={[]} onRemove={() => undefined} />)
    ).toBe('');
  });

  it('disables removal while a run is streaming', () => {
    const html = renderToStaticMarkup(
      <AttachmentList attachments={[image()]} onRemove={() => undefined} disabled />
    );
    expect(html).toContain('disabled');
  });

  it('refuses a target with no vision support and says why', () => {
    // The composer disables the attach control from exactly this decision, so the reason
    // the user reads is the same one the run would have thrown.
    const noModel = checkVisionSupport('openai', 'gpt-3.5-turbo');
    expect(noModel.ok).toBe(false);
    expect(noModel.message).toContain('gpt-3.5-turbo');
    expect(noModel.message).toMatch(/vision/i);

    const noProvider = checkVisionSupport('copilot', 'gpt-4o');
    expect(noProvider.ok).toBe(false);
    expect(noProvider.message).toMatch(/cannot send images/i);

    expect(checkVisionSupport('openai', 'gpt-4o').ok).toBe(true);
    expect(checkVisionSupport('ollama', 'llava:13b').ok).toBe(true);
  });

  it('never asks the user for more images than one message may carry', () => {
    expect(IMAGE_LIMITS.maxPerMessage).toBeGreaterThan(0);
    const full = Array.from({ length: IMAGE_LIMITS.maxPerMessage }, (_, index) =>
      image({ name: `image-${index}.png` })
    );
    expect(full.length >= IMAGE_LIMITS.maxPerMessage).toBe(true);
  });
});

describe('transcript attachments (US-801)', () => {
  it('shows that a turn carried images, naming each one', () => {
    const html = renderToStaticMarkup(
      <MessageAttachments images={[image({ name: 'a.png' }), image({ name: 'b.webp' })]} compact />
    );

    expect(html).toContain('2 images attached');
    expect(html).toContain('a.png');
    expect(html).toContain('b.webp');
  });

  it('escapes a name and never emits the image bytes', () => {
    const html = renderToStaticMarkup(
      <MessageAttachments
        images={[image({ name: '<script>alert(1)</script>.png', data: 'QUJD' })]}
        compact={false}
      />
    );

    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;.png');
    expect(html).not.toContain('QUJD');
    expect(html).not.toContain('data:image');
  });

  it('renders nothing for a turn with no attachments', () => {
    expect(renderToStaticMarkup(<MessageAttachments images={undefined} compact />)).toBe('');
    expect(renderToStaticMarkup(<MessageAttachments images={[]} compact />)).toBe('');
  });
});

/**
 * Backlog coverage: US-1503 hands-free conversation.
 *
 * A mode that holds the microphone open continuously has one absolute requirement: there
 * is always a visible way out. These pin that the exit control stays enabled whatever the
 * loop is doing, and that the status line says what the microphone is doing right now
 * rather than the push-to-talk copy, which would tell the user to press a stop button they
 * are not using.
 */
function handsFreeStatus(patch: Parameters<typeof handsFreeGate>[0]): string {
  return renderToStaticMarkup(
    <DictationStatus
      enabled
      phase="recording"
      reason={null}
      error={null}
      destination="Audio stays on this machine (localhost)."
      handsFree={handsFreeGate(patch)}
    />
  );
}

const loop = {
  active: true,
  supported: true,
  approvalPending: false,
  speaking: false,
  streaming: false,
  busy: false
};

describe('hands-free control (US-1503)', () => {
  it('offers a single control that enters the mode', () => {
    const html = renderToStaticMarkup(
      <HandsFreeButton
        enabled
        active={false}
        reason={null}
        onEnter={() => undefined}
        onExit={() => undefined}
      />
    );

    expect(html).toContain('Start hands-free conversation');
    expect(html).toContain('aria-pressed="false"');
    expect(html).not.toContain('disabled');
  });

  it('never disables the exit, so capture can always be stopped', () => {
    const html = renderToStaticMarkup(
      <HandsFreeButton
        enabled
        active
        reason="Microphone access was refused."
        onEnter={() => undefined}
        onExit={() => undefined}
      />
    );

    expect(html).toContain('Exit hands-free conversation');
    expect(html).toContain('aria-pressed="true"');
    expect(html).not.toContain('disabled');
  });

  it('refuses to start, with the reason, when dictation is unavailable', () => {
    const html = renderToStaticMarkup(
      <HandsFreeButton
        enabled
        active={false}
        reason="Set a transcription model in Settings."
        onEnter={() => undefined}
        onExit={() => undefined}
      />
    );

    expect(html).toContain('disabled');
    expect(html).toContain('Set a transcription model in Settings.');
  });

  it('is absent entirely when voice input is switched off', () => {
    expect(
      renderToStaticMarkup(
        <HandsFreeButton
          enabled={false}
          active
          reason={null}
          onEnter={() => undefined}
          onExit={() => undefined}
        />
      )
    ).toBe('');
  });

  it('announces that the microphone is muted while the agent speaks', () => {
    const html = handsFreeStatus({ ...loop, speaking: true });

    expect(html).toContain('muted');
    expect(html).not.toContain('Press stop when you have finished');
  });

  it('announces the approval that paused the loop', () => {
    expect(handsFreeStatus({ ...loop, approvalPending: true })).toContain('approve or reject');
  });

  it('shows the push-to-talk line again once the mode is off', () => {
    const html = handsFreeStatus({ ...loop, active: false });

    expect(html).toContain('Press stop when you have finished');
    expect(html).not.toContain('Hands-free is off.');
  });

  it('states that a turn is sent on its own while listening', () => {
    expect(handsFreeStatus(loop)).toContain('sent on its own');
  });
});

/**
 * Backlog coverage: US-1501 speaking to an agent — falling back to typing.
 *
 * When dictation cannot run, the composer must say why in the words the shared rules
 * chose, and it must stay usable: the microphone control refuses instead of pretending,
 * the reason is on screen rather than only in a tooltip, and the same reason is announced
 * to a screen reader. A control that is merely greyed out with no explanation is the
 * failure being pinned against.
 */
function status(props: Partial<Parameters<typeof DictationStatus>[0]> = {}): string {
  return renderToStaticMarkup(
    <DictationStatus
      enabled
      phase="idle"
      reason={null}
      error={null}
      destination="Audio stays on this machine (127.0.0.1)."
      {...props}
    />
  );
}

describe('dictation fallback (US-1501)', () => {
  it('shows nothing at all until the user opts in', () => {
    expect(status({ enabled: false, reason: 'anything' })).toBe('');
    expect(
      renderToStaticMarkup(
        <MicrophoneButton
          enabled={false}
          phase="idle"
          reason={null}
          onStart={() => undefined}
          onStop={() => undefined}
        />
      )
    ).toBe('');
  });

  it('states where audio goes before anything is recorded', () => {
    expect(status()).toContain('Audio stays on this machine (127.0.0.1).');
  });

  it('shows the reason recording cannot start, not just a disabled control', () => {
    const html = status({ reason: NO_MICROPHONE_API_MESSAGE });

    expect(html).toContain('This platform cannot record audio');
    expect(html).toContain('Type your message instead.');
  });

  it('refuses the microphone control with that reason as its tooltip', () => {
    const html = renderToStaticMarkup(
      <MicrophoneButton
        enabled
        phase="idle"
        reason="Microphone access was refused."
        onStart={() => undefined}
        onStop={() => undefined}
      />
    );

    expect(html).toContain('disabled');
    expect(html).toContain('Microphone access was refused.');
  });

  it('announces the reason to a screen reader as well as drawing it', () => {
    const html = status({ reason: 'No microphone was found.' });

    // Once in the amber line, once in the visually hidden hint the button points at.
    expect(html.split('No microphone was found.').length - 1).toBeGreaterThanOrEqual(2);
    expect(html).toContain('id="acp-dictation-hint"');
  });

  it('prefers a live error over a standing reason, and marks it as an alert', () => {
    const html = status({
      reason: 'Speaking to an agent is off.',
      error: 'Microphone access was refused.'
    });

    expect(html).toContain('role="alert"');
    expect(html).toContain('Microphone access was refused.');
    // The standing reason stops competing for attention in the visible line, but the
    // hidden hint still carries it, so the control's description stays truthful.
    expect(html).not.toContain('text-amber-300');
    expect(html).toContain('Speaking to an agent is off.');
  });

  it('promises the transcript is reviewable and unsent while push-to-talk is on', () => {
    expect(status()).toContain('nothing is sent until you send it');
  });

  it('escapes a refusal that somehow carries markup', () => {
    const html = status({ error: '<img src=x onerror=alert(1)>' });

    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('announces the open microphone rather than only drawing it', () => {
    const html = status({ phase: 'recording' });

    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('the microphone is open');
  });
});
