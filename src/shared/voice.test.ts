import { describe, expect, it } from 'vitest';
import {
  CODE_BLOCK_NOTICE,
  LINK_NOTICE,
  SPEECH_RATE,
  VOICE_AUDIO_TYPES,
  audioFileExtension,
  checkTranscriptionSupport,
  clampSpeechRate,
  describeAudioDestination,
  endpointHost,
  isLoopbackEndpoint,
  normalizeAudioType,
  providerCanTranscribe,
  stripMarkdownForSpeech
} from './voice';

/**
 * Backlog coverage: US-1501 dictation and US-1502 spoken replies.
 *
 * Both features touch a microphone and a speaker, so the properties pinned here are the
 * privacy ones: nothing records or speaks without consent, and audio never leaves the
 * device without a second, separate consent naming where it goes.
 */

const remote = {
  enabled: true,
  providerType: 'openai-compatible' as const,
  connectionName: 'Cloud STT',
  baseUrl: 'https://stt.example.com/v1',
  model: 'whisper-1',
  allowRemoteAudio: false
};

describe('checkTranscriptionSupport — default deny (US-1501)', () => {
  it('refuses while the feature itself is off', () => {
    const result = checkTranscriptionSupport({ ...remote, enabled: false, allowRemoteAudio: true });

    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/Settings/);
  });

  it('refuses a remote endpoint until audio upload is separately allowed', () => {
    const denied = checkTranscriptionSupport(remote);

    expect(denied.ok).toBe(false);
    expect(denied.onDevice).toBe(false);
    // The refusal must name the host, so consent is never given blind.
    expect(denied.message).toContain('stt.example.com');
  });

  it('allows a remote endpoint only once the second consent is given', () => {
    const allowed = checkTranscriptionSupport({ ...remote, allowRemoteAudio: true });

    expect(allowed.ok).toBe(true);
    expect(allowed.onDevice).toBe(false);
    expect(allowed.message).toContain('stt.example.com');
  });

  it('allows a loopback endpoint without the upload consent, because nothing leaves', () => {
    const local = checkTranscriptionSupport({
      ...remote,
      baseUrl: 'http://127.0.0.1:8080/v1',
      allowRemoteAudio: false
    });

    expect(local.ok).toBe(true);
    expect(local.onDevice).toBe(true);
    expect(local.message).toMatch(/stays on this machine/i);
  });

  it('refuses a provider that cannot transcribe, and names the next step', () => {
    const result = checkTranscriptionSupport({
      ...remote,
      providerType: 'anthropic',
      allowRemoteAudio: true
    });

    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/Cloud STT/);
    expect(result.message).toMatch(/OpenAI-compatible/i);
  });

  it('refuses when no connection or model is configured', () => {
    expect(
      checkTranscriptionSupport({ enabled: true, allowRemoteAudio: true, providerType: null }).ok
    ).toBe(false);
    expect(checkTranscriptionSupport({ ...remote, model: '   ', allowRemoteAudio: true }).ok).toBe(
      false
    );
  });

  it('falls back to the provider default address, and still treats it as remote', () => {
    // An empty base URL does not mean "nowhere": the provider would post to its own
    // default host, so that host must still pass through the upload consent.
    const denied = checkTranscriptionSupport({ ...remote, baseUrl: '' });

    expect(denied.ok).toBe(false);
    expect(denied.onDevice).toBe(false);
    expect(denied.endpoint).not.toBe('');
    expect(checkTranscriptionSupport({ ...remote, baseUrl: '', allowRemoteAudio: true }).ok).toBe(
      true
    );
  });
});

describe('isLoopbackEndpoint — fails closed (US-1501)', () => {
  it('recognises only unambiguous loopback hosts', () => {
    expect(isLoopbackEndpoint('http://localhost:1234/v1')).toBe(true);
    expect(isLoopbackEndpoint('http://127.0.0.1/v1')).toBe(true);
    expect(isLoopbackEndpoint('http://[::1]:9/v1')).toBe(true);
  });

  it('treats anything else, including lookalikes, as remote', () => {
    // A name that merely *contains* localhost still resolves wherever its owner points it.
    expect(isLoopbackEndpoint('https://localhost.evil.example.com/v1')).toBe(false);
    expect(isLoopbackEndpoint('https://127.0.0.1.evil.example.com/v1')).toBe(false);
    expect(isLoopbackEndpoint('https://stt.example.com/v1')).toBe(false);
    expect(isLoopbackEndpoint('not a url')).toBe(false);
    expect(isLoopbackEndpoint('')).toBe(false);
  });
});

describe('describeAudioDestination — never vague (US-1501)', () => {
  it('says plainly when nothing is configured', () => {
    const support = checkTranscriptionSupport({
      enabled: true,
      allowRemoteAudio: true,
      providerType: null
    });

    expect(describeAudioDestination(support)).toMatch(/nothing is recorded/i);
  });

  it('distinguishes staying local from leaving the machine', () => {
    const local = checkTranscriptionSupport({ ...remote, baseUrl: 'http://localhost:8080/v1' });
    const away = checkTranscriptionSupport({ ...remote, allowRemoteAudio: true });

    expect(describeAudioDestination(local)).toMatch(/stays on this machine/i);
    expect(describeAudioDestination(away)).toMatch(/leaves this machine/i);
    expect(describeAudioDestination(away)).toContain('stt.example.com');
  });
});

describe('audio types (US-1501)', () => {
  it('accepts only the allow-listed container types', () => {
    for (const type of VOICE_AUDIO_TYPES) expect(normalizeAudioType(type)).toBe(type);
    expect(normalizeAudioType('application/octet-stream')).toBeNull();
    expect(normalizeAudioType('audio/wav; codecs=1')).toBe(normalizeAudioType('audio/wav'));
    expect(normalizeAudioType(null)).toBeNull();
    expect(normalizeAudioType(undefined)).toBeNull();
  });

  it('maps every accepted type to a file extension', () => {
    for (const type of VOICE_AUDIO_TYPES) {
      expect(audioFileExtension(type)).toMatch(/^[a-z0-9]+$/);
    }
  });

  it('only claims transcription for providers that actually offer it', () => {
    expect(providerCanTranscribe('openai')).toBe(true);
    expect(providerCanTranscribe('openai-compatible')).toBe(true);
    expect(providerCanTranscribe('anthropic')).toBe(false);
    expect(providerCanTranscribe(null)).toBe(false);
    expect(providerCanTranscribe(undefined)).toBe(false);
  });
});

describe('clampSpeechRate (US-1502)', () => {
  it('keeps a sane rate and falls back for anything unusable', () => {
    expect(clampSpeechRate(1.25)).toBe(1.25);
    expect(clampSpeechRate(99)).toBe(SPEECH_RATE.max);
    expect(clampSpeechRate(-4)).toBe(SPEECH_RATE.min);
    expect(clampSpeechRate(Number.NaN)).toBe(SPEECH_RATE.default);
    expect(clampSpeechRate(Number.POSITIVE_INFINITY)).toBe(SPEECH_RATE.default);
    expect(clampSpeechRate('fast')).toBe(SPEECH_RATE.default);
    expect(clampSpeechRate(null)).toBe(SPEECH_RATE.default);
  });
});

describe('stripMarkdownForSpeech (US-1502)', () => {
  it('announces a fenced code block instead of reading it out', () => {
    const spoken = stripMarkdownForSpeech('Here:\n\n```ts\nconst secret = 1;\n```\n\nDone.');

    expect(spoken).toContain(CODE_BLOCK_NOTICE);
    expect(spoken).not.toContain('const secret');
  });

  it('treats an unterminated fence as a code block, so a half-written snippet is not read', () => {
    const spoken = stripMarkdownForSpeech('Try:\n\n```sh\nrm -rf /');

    expect(spoken).toContain(CODE_BLOCK_NOTICE);
    expect(spoken).not.toContain('rm -rf');
  });

  it('collapses URLs rather than spelling them out', () => {
    expect(stripMarkdownForSpeech('See https://example.com/a/b?c=d now')).toBe(
      `See ${LINK_NOTICE} now`
    );
    expect(stripMarkdownForSpeech('See [the docs](https://example.com) now')).toBe(
      'See the docs now'
    );
    expect(stripMarkdownForSpeech('See <https://example.com> now')).toBe(`See ${LINK_NOTICE} now`);
  });

  it('removes syntax markers so punctuation is never spelled at the listener', () => {
    const spoken = stripMarkdownForSpeech(
      '## Heading\n\n- **bold** and _italic_ and `code`\n\n> quoted\n\n| a | b |'
    );

    expect(spoken).not.toMatch(/[#*_`>|]/);
    expect(spoken).toContain('bold');
    expect(spoken).toContain('code');
    expect(spoken).toContain('quoted');
  });

  it('strips raw HTML rather than reading tags aloud', () => {
    const spoken = stripMarkdownForSpeech('<img src=x onerror=alert(1)> hello <b>there</b>');

    expect(spoken).not.toContain('<');
    expect(spoken).not.toContain('onerror');
    expect(spoken).toContain('hello');
    expect(spoken).toContain('there');
  });

  it('handles empty and whitespace-only input without throwing', () => {
    expect(stripMarkdownForSpeech('')).toBe('');
    expect(stripMarkdownForSpeech('   \n\t ')).toBe('');
  });
});
