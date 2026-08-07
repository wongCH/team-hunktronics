import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AppSettings, UpdateStatus } from '@shared/types';

const mocks = vi.hoisted(() => ({
  settingsSet: vi.fn(),
  updatesStatus: vi.fn(),
  updatesCheck: vi.fn(),
  updatesRestart: vi.fn(),
  onStatus: vi.fn(() => () => {})
}));

vi.mock('@/lib/api', () => ({
  api: {
    settings: { get: vi.fn(), set: mocks.settingsSet },
    updates: {
      status: mocks.updatesStatus,
      check: mocks.updatesCheck,
      restart: mocks.updatesRestart,
      onStatus: mocks.onStatus
    },
    skills: { list: vi.fn(async () => []), import: vi.fn(), delete: vi.fn() },
    shell: { openExternal: vi.fn() }
  }
}));

import { MAX_UPDATE_MESSAGE_CHARS, boundedUpdateMessage, useAppStore } from '@/store/useAppStore';
import { UpdatesSettings, UpdatesSettingsPanel } from './SettingsPage';

/**
 * Zustand serves its *initial* snapshot during server rendering, so `setState` cannot drive
 * a store-connected component under `renderToStaticMarkup`. Rendering behaviour is asserted
 * against the prop-driven panel; the store-connected wrapper is covered by the action tests.
 */
function panel(props: Partial<Parameters<typeof UpdatesSettingsPanel>[0]> = {}): string {
  return renderToStaticMarkup(
    <UpdatesSettingsPanel
      enabled={false}
      update={null}
      checking={false}
      onToggle={() => {}}
      onCheck={() => {}}
      onRestart={() => {}}
      {...props}
    />
  );
}

/**
 * Backlog coverage: US-1002 in-app updates.
 *
 * An update is remote code delivery, so the control must be off until the user turns it on,
 * must say plainly that turning it on contacts a remote server, and must never let a feed
 * error reach the page unbounded or block the UI on a check.
 */

function settings(patch: Partial<AppSettings> = {}): AppSettings {
  return {
    theme: 'indigo-nebula',
    experimentalCopilot: false,
    activeConnectionId: null,
    activeModel: null,
    llmWikiPath: null,
    githubClientId: '',
    autoUpdateEnabled: false,
    speakRepliesEnabled: false,
    speechVoiceUri: null,
    speechRate: 1,
    speechLang: null,
    voiceInputEnabled: false,
    voiceConnectionId: null,
    voiceModel: null,
    voiceRemoteAudioAllowed: false,
    ...patch
  };
}

function status(patch: Partial<UpdateStatus> = {}): UpdateStatus {
  return { state: 'disabled', message: 'Automatic updates are off.', enabled: false, ...patch };
}

/** The toggle is a styled button: `bg-neon` is on, `bg-white/10` is off. */
function toggleIsOn(html: string): boolean {
  return html.includes('bg-neon/70');
}

beforeEach(() => {
  mocks.settingsSet.mockReset().mockResolvedValue(settings());
  mocks.updatesStatus.mockReset().mockResolvedValue(status());
  mocks.updatesCheck.mockReset().mockResolvedValue(status());
  mocks.updatesRestart.mockReset().mockResolvedValue(status());
  useAppStore.setState({ settings: settings(), update: null, updateChecking: false });
});

describe('automatic update setting (US-1002)', () => {
  it('is off by default', () => {
    const html = renderToStaticMarkup(<UpdatesSettings />);

    expect(toggleIsOn(html)).toBe(false);
    expect(settings().autoUpdateEnabled).toBe(false);
  });

  it('stays off when settings have not been read yet', () => {
    useAppStore.setState({ settings: null });

    expect(toggleIsOn(renderToStaticMarkup(<UpdatesSettings />))).toBe(false);
  });

  it('shows on only once the user has opted in', () => {
    expect(toggleIsOn(panel({ enabled: true }))).toBe(true);
  });

  it('says that turning it on contacts a remote update server', () => {
    const html = renderToStaticMarkup(<UpdatesSettings />);

    expect(html).toMatch(/remote update server/i);
    expect(html).toMatch(/HTTPS/);
    expect(html).toMatch(/Off by default/i);
  });

  it('announces the current status through a live region', () => {
    const html = panel({ update: status({ state: 'idle', message: 'No update available.' }) });

    expect(html).toContain('role="status"');
    expect(html).toContain('No update available.');
  });

  it('renders a status message as inert text', () => {
    const html = panel({
      update: status({ state: 'error', message: '<img src=x onerror=alert(1)>' })
    });

    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('offers the restart prompt only once a download has completed', () => {
    expect(panel()).not.toContain('Restart and install');
    expect(
      panel({ update: status({ state: 'downloaded', enabled: true, message: 'Update ready.' }) })
    ).toContain('Restart and install');
  });

  it('records a check without blocking, and clears the in-flight flag afterwards', async () => {
    mocks.updatesCheck.mockResolvedValue(
      status({ state: 'available', enabled: true, message: 'Version 0.4.0 is available.' })
    );

    await useAppStore.getState().checkForUpdates();

    expect(useAppStore.getState().updateChecking).toBe(false);
    expect(useAppStore.getState().update?.state).toBe('available');
  });

  it('reports a failed check in place, bounded, instead of throwing', async () => {
    mocks.updatesCheck.mockRejectedValue(new Error('z'.repeat(4_000)));

    await expect(useAppStore.getState().checkForUpdates()).resolves.toBeUndefined();

    const update = useAppStore.getState().update;
    expect(update?.state).toBe('error');
    expect(update?.message.length).toBeLessThanOrEqual(MAX_UPDATE_MESSAGE_CHARS + 1);
    expect(useAppStore.getState().updateChecking).toBe(false);
  });

  it('bounds and collapses any updater message', () => {
    expect(boundedUpdateMessage('  a\n\n b ')).toBe('a b');
    expect(boundedUpdateMessage('')).toMatch(/did not report/);
    expect(boundedUpdateMessage('q'.repeat(2_000))).toHaveLength(MAX_UPDATE_MESSAGE_CHARS + 1);
  });
});
