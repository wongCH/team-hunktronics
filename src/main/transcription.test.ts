import { describe, expect, it, vi } from 'vitest';
import { MAX_SYNTHESIS_CHARS, VOICE_LIMITS } from '@shared/voice';
import {
  allowMediaPermission,
  boundTranscript,
  validateSynthesisRequest,
  validateTranscriptionRequest
} from './transcription';

vi.mock('electron', () => ({}));

describe('synthesis payload validation (US-1502)', () => {
  it('accepts a passage and a plain voice name', () => {
    expect(validateSynthesisRequest({ text: '  Hello there.  ', voice: 'af_heart' })).toEqual({
      text: 'Hello there.',
      voice: 'af_heart'
    });
  });

  it('drops a voice name that is not a plain name, rather than forwarding it', () => {
    expect(validateSynthesisRequest({ text: 'hi', voice: '"}, "model": "x"' }).voice).toBeNull();
    expect(validateSynthesisRequest({ text: 'hi', voice: 42 }).voice).toBeNull();
  });

  it('refuses an empty passage', () => {
    expect(() => validateSynthesisRequest({ text: '   ', voice: null })).toThrow(/nothing/i);
  });

  it('refuses a passage past the ceiling instead of posting it whole', () => {
    const long = 'a'.repeat(MAX_SYNTHESIS_CHARS + 1);
    expect(() => validateSynthesisRequest({ text: long, voice: null })).toThrow(/too long/i);
  });

  it('refuses anything that is not an object', () => {
    expect(() => validateSynthesisRequest('speak')).toThrow(/Invalid speech payload/);
    expect(() => validateSynthesisRequest(['speak'])).toThrow(/Invalid speech payload/);
  });
});

/**
 * Backlog coverage: US-1501 speaking to an agent — the refusal paths.
 *
 * Everything here is a way for dictation NOT to happen, which is the half that has to be
 * right. The permission gate is the last thing standing between a page in the renderer and
 * an open microphone; the payload validator is the only thing standing between the renderer
 * and an arbitrary blob being posted to a configured endpoint; and the transcript bound is
 * what stops a spoken password becoming a conversation title.
 *
 * A denial is never silent and never half-granted: it either returns false or throws a
 * sentence the composer shows verbatim.
 */

describe('microphone permission gate (US-1501)', () => {
  it('grants audio capture only while the dictation opt-in is on', () => {
    expect(allowMediaPermission({ permission: 'audioCapture', voiceInputEnabled: true })).toBe(
      true
    );
    expect(allowMediaPermission({ permission: 'audioCapture', voiceInputEnabled: false })).toBe(
      false
    );
  });

  it('treats the setting being off as exactly the same as refusing at the OS prompt', () => {
    // The composer surfaces this denial as "permission refused", so an unread or corrupt
    // setting must land on the same answer as an explicit no.
    expect(
      allowMediaPermission({
        permission: 'media',
        voiceInputEnabled: false,
        mediaTypes: ['audio']
      })
    ).toBe(false);
  });

  it('grants a combined media request only for audio', () => {
    expect(
      allowMediaPermission({ permission: 'media', voiceInputEnabled: true, mediaTypes: ['audio'] })
    ).toBe(true);
  });

  it('refuses a request that also asks for video rather than half-granting it', () => {
    expect(
      allowMediaPermission({
        permission: 'media',
        voiceInputEnabled: true,
        mediaTypes: ['audio', 'video']
      })
    ).toBe(false);
  });

  it('refuses a media request that names no kind at all', () => {
    expect(allowMediaPermission({ permission: 'media', voiceInputEnabled: true })).toBe(false);
    expect(
      allowMediaPermission({ permission: 'media', voiceInputEnabled: true, mediaTypes: null })
    ).toBe(false);
  });

  it('refuses every other permission Chromium can ask for, opt-in or not', () => {
    for (const permission of [
      'geolocation',
      'notifications',
      'camera',
      'clipboard-read',
      'display-capture',
      'midi',
      'openExternal',
      ''
    ]) {
      expect(allowMediaPermission({ permission, voiceInputEnabled: true })).toBe(false);
    }
  });
});

describe('dictation payload validation (US-1501)', () => {
  const audio = () => ({
    connectionId: 'connection-1',
    model: 'whisper-1',
    mediaType: 'audio/webm',
    data: 'AAAA',
    byteLength: 3
  });

  it('accepts a well-formed turn and recomputes the byte length itself', () => {
    const request = validateTranscriptionRequest({ ...audio(), byteLength: 999_999 });

    expect(request.connectionId).toBe('connection-1');
    expect(request.mediaType).toBe('audio/webm');
    // The renderer's claimed length is never trusted; it is derived from the payload.
    expect(request.byteLength).toBe(3);
  });

  it('normalises a codec-qualified container to its allow-listed type', () => {
    expect(
      validateTranscriptionRequest({ ...audio(), mediaType: 'audio/webm;codecs=opus' }).mediaType
    ).toBe('audio/webm');
  });

  it('refuses anything that is not an object', () => {
    for (const input of [null, undefined, 'audio', 42, []]) {
      expect(() => validateTranscriptionRequest(input)).toThrow(/Invalid dictation payload/);
    }
  });

  it('refuses a missing or oversized connection and model', () => {
    expect(() => validateTranscriptionRequest({ ...audio(), connectionId: '   ' })).toThrow(
      /transcription connection/i
    );
    expect(() =>
      validateTranscriptionRequest({ ...audio(), connectionId: 'x'.repeat(201) })
    ).toThrow(/transcription connection/i);
    expect(() => validateTranscriptionRequest({ ...audio(), model: '' })).toThrow(
      /transcription model/i
    );
  });

  it('refuses a container that is not on the shared allow-list', () => {
    for (const mediaType of ['audio/flac', 'video/mp4', 'text/plain', '']) {
      expect(() => validateTranscriptionRequest({ ...audio(), mediaType })).toThrow(
        /Unsupported audio format/
      );
    }
  });

  it('refuses a payload that is not base64, so a path or script cannot be forwarded', () => {
    for (const data of ['../../etc/passwd', '<script>', 'AA AA', 'AA%3D']) {
      expect(() => validateTranscriptionRequest({ ...audio(), data })).toThrow(/not usable audio/);
    }
  });

  it('refuses an empty recording before anything is sent', () => {
    expect(() => validateTranscriptionRequest({ ...audio(), data: '' })).toThrow(
      /recording was empty/
    );
  });

  it('refuses a recording past the byte ceiling rather than truncating it', () => {
    const tooBig = 'A'.repeat(Math.ceil((VOICE_LIMITS.maxAudioBytes / 3) * 4) + 8);

    expect(() => validateTranscriptionRequest({ ...audio(), data: tooBig })).toThrow(
      /not usable audio|too long/
    );
  });
});

describe('transcript bounding (US-1501)', () => {
  it('redacts a secret that was read aloud', () => {
    const spoken = boundTranscript('the key is sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789');

    expect(spoken).not.toContain('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789');
  });

  it('collapses whitespace so a transcript cannot forge layout', () => {
    expect(boundTranscript('  one\n\ntwo\t\tthree  ')).toBe('one two three');
  });

  it('bounds an endpoint that returns far more than it was asked for', () => {
    expect(boundTranscript('a'.repeat(VOICE_LIMITS.maxTranscriptChars * 3))).toHaveLength(
      VOICE_LIMITS.maxTranscriptChars
    );
  });

  it('survives an endpoint that returns nothing usable', () => {
    expect(boundTranscript('')).toBe('');
    expect(boundTranscript('   \n\t ')).toBe('');
    expect(boundTranscript(undefined as unknown as string)).toBe('');
  });
});
