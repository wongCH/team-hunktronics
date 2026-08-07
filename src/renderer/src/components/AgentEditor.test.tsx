import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SpeechVoiceLike } from '@/lib/speech';

vi.mock('@/lib/api', () => ({ api: {} }));

import { AgentVoicePicker } from './AgentEditor';
import { resolveSpeechOptions } from '@/store/useChatStore';

/**
 * Backlog coverage: US-1502 hearing the agent reply — the per-agent voice.
 *
 * Two things matter here and both are privacy-shaped. Only voices the platform
 * synthesises locally are ever offered, so choosing one can never route reply text to a
 * cloud speech service. And an unset agent voice means "use the one from Settings", never
 * "this agent is silent" — an absence that read as silence would quietly stop replies
 * being spoken at all.
 */
function voice(patch: Partial<SpeechVoiceLike> = {}): SpeechVoiceLike {
  return {
    voiceURI: 'com.apple.voice.compact.en-GB.Daniel',
    name: 'Daniel',
    lang: 'en-GB',
    localService: true,
    default: false,
    ...patch
  } as SpeechVoiceLike;
}

function picker(props: Partial<Parameters<typeof AgentVoicePicker>[0]> = {}): string {
  return renderToStaticMarkup(
    <AgentVoicePicker
      voiceUri={null}
      voices={[voice()]}
      unavailable={null}
      onChange={() => undefined}
      {...props}
    />
  );
}

describe('per-agent voice (US-1502)', () => {
  it('offers every installed local voice with its language', () => {
    const html = picker({
      voices: [voice(), voice({ voiceURI: 'fr', name: 'Amélie', lang: 'fr-FR' })]
    });

    expect(html).toContain('Daniel · en-GB');
    expect(html).toContain('Amélie · fr-FR');
  });

  it('describes the unset choice as inheriting Settings, never as silence', () => {
    const html = picker();

    expect(html).toContain('Use the voice chosen in Settings');
    expect(html).not.toMatch(/none|silent|no voice/i);
  });

  it('selects the voice the agent already carries', () => {
    const html = picker({ voiceUri: 'com.apple.voice.compact.en-GB.Daniel' });

    expect(html).toContain('selected=""');
  });

  it('explains itself instead of offering a dead control when synthesis is unavailable', () => {
    const html = picker({ unavailable: 'This platform cannot speak text aloud.' });

    expect(html).toContain('disabled');
    expect(html).toContain('This platform cannot speak text aloud.');
  });

  it('explains an empty voice list rather than showing an empty menu', () => {
    const html = picker({ voices: [] });

    expect(html).toContain('disabled');
    expect(html).toContain('No local voices are installed');
  });

  it('escapes a voice name that carries markup', () => {
    const html = picker({ voices: [voice({ name: '<img src=x onerror=alert(1)>' })] });

    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });
});

describe('voice precedence (US-1502)', () => {
  const settings = {
    speechVoiceUri: 'settings-voice',
    speechRate: 1.4,
    speechLang: 'en-GB'
  } as never;

  it('lets an agent voice override the global choice', () => {
    expect(resolveSpeechOptions(settings, 'agent-voice').voiceUri).toBe('agent-voice');
  });

  it('falls back to the Settings voice when the agent has none', () => {
    expect(resolveSpeechOptions(settings, null).voiceUri).toBe('settings-voice');
    expect(resolveSpeechOptions(settings, undefined).voiceUri).toBe('settings-voice');
  });

  it('falls back to the platform default when neither is set', () => {
    expect(resolveSpeechOptions(null, null).voiceUri).toBeNull();
  });

  it('keeps rate and language global, because only the voice is per agent', () => {
    const options = resolveSpeechOptions(settings, 'agent-voice');

    expect(options.rate).toBe(1.4);
    expect(options.lang).toBe('en-GB');
  });

  it('uses the default rate when settings have not been read yet', () => {
    expect(resolveSpeechOptions(undefined, null).rate).toBe(1);
  });
});
