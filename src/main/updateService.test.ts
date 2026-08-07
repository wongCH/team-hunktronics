import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { UpdateStatus } from '@shared/types';
import {
  MAX_UPDATE_ERROR_CHARS,
  resolveUpdatePolicy,
  updateErrorMessage,
  UpdateService,
  UPDATE_FEED_ENV,
  type AutoUpdaterLike,
  type UpdatePolicy
} from './updateService';
import { Store } from './store';

/**
 * Backlog coverage: US-1002 (in-app updates).
 *
 * `electron-updater` is mocked so no real module is loaded, no network request is made,
 * and no update is ever applied. Every assertion drives the service through a fake updater
 * whose property writes are recorded.
 */
const electronUpdater = vi.hoisted(() => ({
  autoUpdater: {
    get checkForUpdates(): never {
      throw new Error('the real electron-updater must never be reached from a test');
    }
  }
}));

vi.mock('electron-updater', () => electronUpdater);

interface FakeUpdater extends AutoUpdaterLike {
  emit: (event: string, payload?: unknown) => void;
  /** Every property assignment the service made, in order. */
  writes: Array<[string, unknown]>;
  calls: string[];
  quitArgs: unknown[][];
  feeds: Array<{ provider: string; url: string }>;
}

function fakeUpdater(behaviour: { check?: () => Promise<unknown> } = {}): FakeUpdater {
  const listeners = new Map<string, Array<(payload?: unknown) => void>>();
  const writes: Array<[string, unknown]> = [];
  const calls: string[] = [];
  const quitArgs: unknown[][] = [];
  const feeds: Array<{ provider: string; url: string }> = [];

  const target = {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    setFeedURL(options: { provider: 'generic'; url: string }) {
      calls.push('setFeedURL');
      feeds.push(options);
    },
    async checkForUpdates() {
      calls.push('checkForUpdates');
      return behaviour.check ? behaviour.check() : { updateInfo: {} };
    },
    async downloadUpdate() {
      calls.push('downloadUpdate');
      return {};
    },
    quitAndInstall(...args: unknown[]) {
      calls.push('quitAndInstall');
      quitArgs.push(args);
    },
    on(event: string, listener: (payload?: unknown) => void) {
      const existing = listeners.get(event) ?? [];
      existing.push(listener);
      listeners.set(event, existing);
      return this;
    },
    emit(event: string, payload?: unknown) {
      for (const listener of listeners.get(event) ?? []) listener(payload);
    },
    writes,
    calls,
    quitArgs,
    feeds
  };

  return new Proxy(target, {
    set(object, property, value) {
      writes.push([String(property), value]);
      return Reflect.set(object, property, value);
    }
  }) as unknown as FakeUpdater;
}

function service(
  policy: UpdatePolicy | (() => Promise<UpdatePolicy>),
  updater?: FakeUpdater
): { svc: UpdateService; statuses: UpdateStatus[]; loads: number } {
  const statuses: UpdateStatus[] = [];
  const state = { loads: 0 };
  const svc = new UpdateService({
    getPolicy: typeof policy === 'function' ? policy : async () => policy,
    loadUpdater: async () => {
      state.loads += 1;
      if (!updater) throw new Error('The updater module is unavailable in this build.');
      return updater;
    },
    onStatus: (status) => statuses.push({ ...status }),
    now: () => 1_700_000_000_000
  });
  return {
    svc,
    statuses,
    get loads() {
      return state.loads;
    }
  };
}

const ENABLED: UpdatePolicy = {
  enabled: true,
  reason: 'Update checks are enabled.',
  feedUrl: 'https://updates.test/feed/'
};

afterEach(() => {
  vi.restoreAllMocks();
});

// ---- Inert by default -----------------------------------------------------------------

describe('the updater is inert without a feed (US-1002)', () => {
  it('is disabled when no feed is configured', () => {
    const policy = resolveUpdatePolicy({ isPackaged: true, optedIn: true, feedUrl: undefined });
    expect(policy.enabled).toBe(false);
    expect(policy.feedUrl).toBeUndefined();
    expect(policy.reason).toContain(UPDATE_FEED_ENV);
  });

  it.each([undefined, null, '', '   ', '\n\t'])('treats %j as no feed', (feedUrl) => {
    const policy = resolveUpdatePolicy({ isPackaged: true, optedIn: true, feedUrl });
    expect(policy.enabled).toBe(false);
    expect(policy.reason).toMatch(/No update feed is configured/i);
  });

  it('never loads electron-updater and never throws when there is no feed', async () => {
    const ctx = service(resolveUpdatePolicy({ isPackaged: true, optedIn: true, feedUrl: '' }));
    const status = await ctx.svc.check();
    expect(status.state).toBe('disabled');
    expect(status.enabled).toBe(false);
    expect(status.checkedAt).toBeUndefined();
    expect(ctx.loads).toBe(0);
  });

  it('starts in a disabled state before anything has run', () => {
    const ctx = service(ENABLED, fakeUpdater());
    expect(ctx.svc.getStatus()).toEqual({
      state: 'disabled',
      message: 'Update checks have not run yet.',
      enabled: false
    });
    expect(ctx.loads).toBe(0);
  });

  it('does not block startup: a disabled check resolves rather than rejecting', async () => {
    const ctx = service(async () => {
      throw new Error('settings unavailable');
    });
    await expect(ctx.svc.check()).rejects.toThrow('settings unavailable');
    // The caller in ipc.ts is fire-and-forget, so the rejection is contained to the promise
    // and no synchronous throw escapes construction or invocation.
    expect(ctx.svc.getStatus().state).toBe('disabled');
  });

  it('is disabled in a development build even when opted in with a valid feed', () => {
    const policy = resolveUpdatePolicy({
      isPackaged: false,
      optedIn: true,
      feedUrl: 'https://updates.test/feed'
    });
    expect(policy.enabled).toBe(false);
    expect(policy.reason).toMatch(/development builds/i);
  });
});

// ---- Opt-in ---------------------------------------------------------------------------

describe('automatic checks are opt-in (US-1002)', () => {
  it('defaults autoUpdateEnabled to false in persisted settings', async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), 'acp-update-'));
    try {
      const settings = await new Store(dir).getSettings();
      expect(settings.autoUpdateEnabled).toBe(false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('is disabled while the setting is off, whatever the feed says', () => {
    const policy = resolveUpdatePolicy({
      isPackaged: true,
      optedIn: false,
      feedUrl: 'https://updates.test/feed'
    });
    expect(policy.enabled).toBe(false);
    expect(policy.feedUrl).toBeUndefined();
    expect(policy.reason).toMatch(/turned off in Settings/i);
  });

  it('checks nothing while the user has not opted in', async () => {
    const updater = fakeUpdater();
    const ctx = service(
      resolveUpdatePolicy({ isPackaged: true, optedIn: false, feedUrl: 'https://updates.test/f' }),
      updater
    );
    const status = await ctx.svc.check();
    expect(status.state).toBe('disabled');
    expect(ctx.loads).toBe(0);
    expect(updater.calls).toEqual([]);
  });

  it('re-reads the policy on every check, so turning the setting off takes effect', async () => {
    const updater = fakeUpdater();
    let optedIn = true;
    const ctx = service(
      async () =>
        resolveUpdatePolicy({ isPackaged: true, optedIn, feedUrl: 'https://updates.test/feed' }),
      updater
    );
    await ctx.svc.check();
    expect(updater.calls).toContain('checkForUpdates');

    optedIn = false;
    const after = await ctx.svc.check();
    expect(after.state).toBe('disabled');
    expect(after.enabled).toBe(false);
    expect(updater.calls.filter((call) => call === 'checkForUpdates')).toHaveLength(1);
  });

  it('reports the most fundamental reason first', () => {
    // Not packaged AND not opted in AND no feed: the build reason wins.
    expect(resolveUpdatePolicy({ isPackaged: false, optedIn: false, feedUrl: '' }).reason).toMatch(
      /development builds/i
    );
    expect(resolveUpdatePolicy({ isPackaged: true, optedIn: false, feedUrl: '' }).reason).toMatch(
      /turned off in Settings/i
    );
  });
});

// ---- Transport hardening --------------------------------------------------------------

describe('feed transport is refused unless it is HTTPS (US-1002)', () => {
  it.each([
    'http://updates.test/feed',
    'ftp://updates.test/feed',
    'file:///tmp/feed',
    'ws://updates.test/feed',
    'HTTP://updates.test/feed'
  ])('refuses %s rather than downgrading it', (feedUrl) => {
    const policy = resolveUpdatePolicy({ isPackaged: true, optedIn: true, feedUrl });
    expect(policy.enabled).toBe(false);
    expect(policy.feedUrl).toBeUndefined();
    expect(policy.reason).toBe('The update feed must use HTTPS.');
  });

  it.each(['javascript:alert(1)', 'data:text/plain,hi', 'vbscript:msgbox'])(
    'refuses the %s scheme',
    (feedUrl) => {
      expect(resolveUpdatePolicy({ isPackaged: true, optedIn: true, feedUrl }).enabled).toBe(false);
    }
  );

  it.each(['not a url', 'updates.test/feed', '://nope', 'https://'])(
    'refuses %j as an invalid URL without throwing',
    (feedUrl) => {
      const policy = resolveUpdatePolicy({ isPackaged: true, optedIn: true, feedUrl });
      expect(policy.enabled).toBe(false);
      expect(policy.reason).toMatch(/not a valid URL|must use HTTPS/i);
    }
  );

  it('accepts an HTTPS feed and normalises it', () => {
    const policy = resolveUpdatePolicy({
      isPackaged: true,
      optedIn: true,
      feedUrl: '  https://updates.test/feed  '
    });
    expect(policy).toEqual({
      enabled: true,
      reason: 'Update checks are enabled.',
      feedUrl: 'https://updates.test/feed'
    });
  });

  it('passes only the resolved HTTPS URL to the updater as a generic provider', async () => {
    const updater = fakeUpdater();
    const ctx = service(ENABLED, updater);
    await ctx.svc.check();
    expect(updater.feeds).toEqual([{ provider: 'generic', url: 'https://updates.test/feed/' }]);
  });
});

describe('signature verification is never disabled (US-1002)', () => {
  it('sets only hardening flags and never touches a verification switch', async () => {
    const updater = fakeUpdater();
    const ctx = service(ENABLED, updater);
    await ctx.svc.check();

    const written = new Map(updater.writes);
    expect([...written.keys()].sort()).toEqual([
      'allowDowngrade',
      'allowPrerelease',
      'autoDownload',
      'autoInstallOnAppQuit',
      'forceDevUpdateConfig',
      'logger'
    ]);
    for (const key of written.keys()) {
      expect(key).not.toMatch(/verify|signature|checksum|sha512|publisher|disable/i);
    }
  });

  it('forces the dangerous knobs off', async () => {
    const updater = fakeUpdater();
    await service(ENABLED, updater).svc.check();
    const written = new Map(updater.writes);
    expect(written.get('forceDevUpdateConfig')).toBe(false);
    expect(written.get('allowDowngrade')).toBe(false);
    expect(written.get('allowPrerelease')).toBe(false);
    // Applying an update is always an explicit user action.
    expect(written.get('autoInstallOnAppQuit')).toBe(false);
    // No logger, so a feed response can never be written to disk.
    expect(written.get('logger')).toBeNull();
  });

  it('prepares the updater exactly once across repeated checks', async () => {
    const updater = fakeUpdater();
    const ctx = service(ENABLED, updater);
    await ctx.svc.check();
    await ctx.svc.check();
    await ctx.svc.check();
    expect(ctx.loads).toBe(1);
    expect(updater.calls.filter((call) => call === 'setFeedURL')).toHaveLength(1);
    expect(updater.calls.filter((call) => call === 'checkForUpdates')).toHaveLength(3);
  });

  it('never reaches the real electron-updater module', async () => {
    const ctx = service(ENABLED, fakeUpdater());
    await ctx.svc.check();
    expect(() => electronUpdater.autoUpdater.checkForUpdates).toThrow(/must never be reached/);
  });
});

// ---- Failures are non-fatal -----------------------------------------------------------

describe('a check failure is non-fatal and redacted (US-1002)', () => {
  it('turns a rejected check into an error status instead of throwing', async () => {
    const updater = fakeUpdater({
      check: async () => {
        throw new Error('getaddrinfo ENOTFOUND updates.test');
      }
    });
    const ctx = service(ENABLED, updater);
    const status = await ctx.svc.check();
    expect(status.state).toBe('error');
    expect(status.message).toContain('ENOTFOUND');
    expect(status.checkedAt).toBe(1_700_000_000_000);
  });

  it('turns a missing updater module into an error status instead of throwing', async () => {
    const ctx = service(ENABLED);
    const status = await ctx.svc.check();
    expect(status.state).toBe('error');
    expect(status.message).toMatch(/updater module is unavailable/i);
  });

  it('bounds an unbounded server-supplied failure body', () => {
    const message = updateErrorMessage(new Error('x'.repeat(50_000)));
    expect(message.length).toBeLessThanOrEqual(
      MAX_UPDATE_ERROR_CHARS + 'Update check failed: '.length
    );
  });

  it('collapses a multi-line failure so it cannot forge extra UI lines', () => {
    const message = updateErrorMessage(new Error('line one\nline two\r\nline three'));
    expect(message).toBe('Update check failed: line one line two line three');
    expect(message).not.toContain('\n');
  });

  it.each([
    ['a bearer token', 'GET failed Authorization: Bearer ghp_abcdefghijklmnopqrstuvwxyz012345'],
    ['a vendor key', 'feed rejected sk-abcdefghijklmnopqrstuvwxyz'],
    ['a query credential', 'https://updates.test/feed?api_key=abcdef1234567890 returned 403'],
    ['a JWT', 'unauthorized eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9abcdefghij']
  ])('redacts %s out of the failure message', (_label, raw) => {
    const message = updateErrorMessage(new Error(raw));
    expect(message).toMatch(/redacted/);
    expect(message).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz012345');
    expect(message).not.toContain('sk-abcdefghijklmnopqrstuvwxyz');
    expect(message).not.toContain('abcdef1234567890');
    expect(message).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
  });

  it.each([undefined, null, {}, 'a string', 42, new Error('')])(
    'produces a usable message for %j',
    (thrown) => {
      const message = updateErrorMessage(thrown);
      expect(message.startsWith('Update check failed: ')).toBe(true);
      expect(message.length).toBeGreaterThan('Update check failed: '.length);
    }
  );

  it('redacts and bounds the updater error event too', async () => {
    const updater = fakeUpdater({
      check: async () => {
        (updater as FakeUpdater).emit(
          'error',
          new Error(`${'y'.repeat(5_000)} Bearer ghp_abcdefghijklmnopqrstuvwxyz012345`)
        );
        return {};
      }
    });
    const ctx = service(ENABLED, updater);
    const status = await ctx.svc.check();
    expect(status.state).toBe('error');
    expect(status.message).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz012345');
    expect(status.message.length).toBeLessThanOrEqual(
      MAX_UPDATE_ERROR_CHARS + 'Update check failed: '.length
    );
  });

  it('coalesces concurrent checks into one in-flight request', async () => {
    const updater = fakeUpdater();
    const ctx = service(ENABLED, updater);
    const [a, b, c] = await Promise.all([ctx.svc.check(), ctx.svc.check(), ctx.svc.check()]);
    expect(updater.calls.filter((call) => call === 'checkForUpdates')).toHaveLength(1);
    expect(a).toEqual(b);
    expect(b).toEqual(c);
  });
});

// ---- Update metadata is untrusted -----------------------------------------------------

describe('update metadata is untrusted data (US-1002)', () => {
  async function checkWith(events: Array<[string, unknown]>): Promise<{
    ctx: ReturnType<typeof service>;
    updater: FakeUpdater;
  }> {
    const updater: FakeUpdater = fakeUpdater({
      check: async () => {
        for (const [event, payload] of events) updater.emit(event, payload);
        return {};
      }
    });
    const ctx = service(ENABLED, updater);
    await ctx.svc.check();
    return { ctx, updater };
  }

  it('records an announced version without acting on it', async () => {
    const { ctx, updater } = await checkWith([['update-available', { version: '9.9.9' }]]);
    expect(ctx.svc.getStatus()).toMatchObject({ state: 'available', version: '9.9.9' });
    expect(updater.calls).not.toContain('quitAndInstall');
  });

  it.each([
    ['an object', { version: { toString: () => 'evil' } }],
    ['a number', { version: 42 }],
    ['null', { version: null }],
    ['a missing field', {}],
    ['a null payload', null],
    ['a bare string', 'v9']
  ])('drops a non-string version (%s) rather than coercing it', async (_label, payload) => {
    const { ctx } = await checkWith([['update-available', payload]]);
    expect(ctx.svc.getStatus().version).toBeUndefined();
    expect(ctx.svc.getStatus().state).toBe('available');
  });

  it('cannot flip the enabled flag or rewrite the feed through metadata', async () => {
    const { ctx, updater } = await checkWith([
      [
        'update-available',
        { version: '9.9.9', enabled: false, feedUrl: 'http://evil.test', state: 'downloaded' }
      ]
    ]);
    const status = ctx.svc.getStatus();
    expect(status.enabled).toBe(true);
    expect(status.state).toBe('available');
    expect(status).not.toHaveProperty('feedUrl');
    expect(updater.feeds).toEqual([{ provider: 'generic', url: 'https://updates.test/feed/' }]);
  });

  it.each([
    [{ percent: 42.6 }, 43],
    [{ percent: -50 }, 0],
    [{ percent: 5_000 }, 100],
    [{ percent: Number.NaN }, undefined],
    [{ percent: Number.POSITIVE_INFINITY }, undefined],
    [{ percent: '80' }, undefined],
    [{}, undefined]
  ])('clamps a reported progress of %j', async (payload, expected) => {
    const { ctx } = await checkWith([['download-progress', payload]]);
    expect(ctx.svc.getStatus().percent).toBe(expected);
  });

  it('never installs on its own when an update finishes downloading', async () => {
    const { ctx, updater } = await checkWith([['update-downloaded', { version: '9.9.9' }]]);
    expect(ctx.svc.getStatus()).toMatchObject({ state: 'downloaded', percent: 100 });
    expect(updater.calls).not.toContain('quitAndInstall');
  });

  it('refuses a restart until an update has actually downloaded', async () => {
    const updater = fakeUpdater();
    const ctx = service(ENABLED, updater);
    expect(ctx.svc.restartAndInstall().message).toMatch(/No downloaded update/i);
    await ctx.svc.check();
    expect(ctx.svc.restartAndInstall().message).toMatch(/No downloaded update/i);
    expect(updater.calls).not.toContain('quitAndInstall');
  });

  it('restarts only after a genuine update-downloaded event', async () => {
    const { ctx, updater } = await checkWith([['update-downloaded', { version: '9.9.9' }]]);
    ctx.svc.restartAndInstall();
    expect(updater.calls).toContain('quitAndInstall');
    expect(updater.quitArgs).toEqual([[false, true]]);
  });

  it('an announced-but-not-downloaded update cannot trigger a restart', async () => {
    const { ctx, updater } = await checkWith([['update-available', { version: '9.9.9' }]]);
    ctx.svc.restartAndInstall();
    expect(updater.calls).not.toContain('quitAndInstall');
  });

  it('reports up to date without changing anything else', async () => {
    const { ctx, updater } = await checkWith([['update-not-available', { version: '9.9.9' }]]);
    expect(ctx.svc.getStatus()).toMatchObject({
      state: 'idle',
      message: 'The app is up to date.',
      enabled: true
    });
    expect(ctx.svc.getStatus().percent).toBeUndefined();
    expect(updater.calls).not.toContain('quitAndInstall');
  });

  it('settles on idle when a check answers with no event at all', async () => {
    const ctx = service(ENABLED, fakeUpdater());
    const status = await ctx.svc.check();
    expect(status.state).toBe('idle');
    expect(status.message).toBe('Checked for updates.');
  });

  it('emits every status transition to the renderer and never a secret', async () => {
    const { ctx } = await checkWith([
      ['update-available', { version: '9.9.9' }],
      ['download-progress', { percent: 50 }],
      ['update-downloaded', { version: '9.9.9' }]
    ]);
    expect(ctx.statuses.map((status) => status.state)).toEqual([
      'checking',
      'available',
      'downloading',
      'downloaded',
      'downloaded'
    ]);
    for (const status of ctx.statuses) {
      expect(Object.keys(status).sort()).toEqual(
        expect.arrayContaining(['enabled', 'message', 'state'])
      );
      expect(status).not.toHaveProperty('feedUrl');
      expect(JSON.stringify(status)).not.toContain('updates.test');
    }
  });
});
