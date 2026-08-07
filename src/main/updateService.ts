import type { UpdateStatus } from '@shared/types';
import { redact } from './mcpService';

/**
 * In-app auto-update (US-1002).
 *
 * An update is remote code delivery, so this module is deliberately hard to switch on:
 *
 *  - it is inert unless the build is PACKAGED, the user has opted in, and an HTTPS feed
 *    is configured. Any one of those missing leaves the updater disabled with a reason;
 *  - the feed must be `https:`. A plaintext feed is refused, not downgraded;
 *  - signature verification is never disabled. `electron-updater` validates the downloaded
 *    artifact against the running app's code signature, and nothing here overrides that;
 *  - nothing installs itself. `autoInstallOnAppQuit` is forced off, so applying an update
 *    always requires an explicit user action;
 *  - every failure is non-fatal: it becomes a status message, never a thrown startup error.
 *
 * The environment variable is a URL only. No token, account, or credential is read here.
 */

/** Environment variable naming the HTTPS update feed. Empty or absent leaves updates off. */
export const UPDATE_FEED_ENV = 'ACP_UPDATE_FEED_URL';

/** Upper bound on the failure reason surfaced from a check, in characters. */
export const MAX_UPDATE_ERROR_CHARS = 300;

/**
 * Turns any failure into a bounded, single-line, redacted status message.
 *
 * The feed is remote and third-party: `electron-updater` errors routinely echo the feed
 * URL and whatever body the server returned, so the text is redacted for token shapes and
 * truncated rather than pushed to the renderer whole.
 */
export function updateErrorMessage(error: unknown): string {
  const raw = (error as { message?: unknown } | null | undefined)?.message;
  const text = typeof raw === 'string' && raw.trim() ? raw : 'unknown error';
  const safe = redact(text).replace(/\s+/g, ' ').trim().slice(0, MAX_UPDATE_ERROR_CHARS);
  return `Update check failed: ${safe || 'unknown error'}`;
}

export interface UpdatePolicyInput {
  /** `app.isPackaged`: a dev build must never replace itself. */
  isPackaged: boolean;
  /** The `autoUpdateEnabled` app setting. */
  optedIn: boolean;
  /** Raw feed value from the environment. */
  feedUrl?: string | null;
}

export interface UpdatePolicy {
  enabled: boolean;
  reason: string;
  /** Present only when `enabled` is true; always an `https:` URL. */
  feedUrl?: string;
}

/**
 * Pure decision logic, deliberately ordered so the most fundamental reason wins.
 *
 * Returns no credential and no secret, so the result is safe to log and safe to send to
 * the renderer verbatim.
 */
export function resolveUpdatePolicy(input: UpdatePolicyInput): UpdatePolicy {
  if (!input.isPackaged) {
    return { enabled: false, reason: 'Updates are disabled in development builds.' };
  }
  if (!input.optedIn) {
    return { enabled: false, reason: 'Automatic update checks are turned off in Settings.' };
  }
  const raw = typeof input.feedUrl === 'string' ? input.feedUrl.trim() : '';
  if (!raw) {
    return {
      enabled: false,
      reason: `No update feed is configured. Set ${UPDATE_FEED_ENV} to an HTTPS feed URL.`
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { enabled: false, reason: 'The configured update feed is not a valid URL.' };
  }
  if (parsed.protocol !== 'https:') {
    return { enabled: false, reason: 'The update feed must use HTTPS.' };
  }
  return { enabled: true, reason: 'Update checks are enabled.', feedUrl: parsed.toString() };
}

/**
 * The slice of `electron-updater`'s `autoUpdater` this service drives.
 *
 * Declared structurally rather than imported as a type so the module is only required when
 * an update is actually attempted, and so tests can drive the whole lifecycle with a fake.
 */
export interface AutoUpdaterLike {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  allowDowngrade?: boolean;
  allowPrerelease?: boolean;
  forceDevUpdateConfig?: boolean;
  logger?: unknown;
  setFeedURL(options: { provider: 'generic'; url: string }): void;
  checkForUpdates(): Promise<unknown>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
  on(event: string, listener: (payload?: unknown) => void): unknown;
}

export interface UpdateServiceDeps {
  /** Resolves the current policy; re-read on every action so a settings change takes effect. */
  getPolicy: () => Promise<UpdatePolicy>;
  /** Loads `electron-updater`. Only called once a policy has already allowed the check. */
  loadUpdater: () => Promise<AutoUpdaterLike>;
  /** Pushes a status change to the renderer. */
  onStatus?: (status: UpdateStatus) => void;
  now?: () => number;
}

function versionOf(payload: unknown): string | undefined {
  const version = (payload as { version?: unknown } | null | undefined)?.version;
  return typeof version === 'string' ? version : undefined;
}

function percentOf(payload: unknown): number | undefined {
  const percent = (payload as { percent?: unknown } | null | undefined)?.percent;
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return undefined;
  return Math.max(0, Math.min(100, Math.round(percent)));
}

export class UpdateService {
  private status: UpdateStatus = {
    state: 'disabled',
    message: 'Update checks have not run yet.',
    enabled: false
  };
  private updater: AutoUpdaterLike | null = null;
  private inFlight: Promise<UpdateStatus> | null = null;

  constructor(private readonly deps: UpdateServiceDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private set(next: Partial<UpdateStatus>): UpdateStatus {
    this.status = { ...this.status, ...next };
    this.deps.onStatus?.(this.status);
    return this.status;
  }

  getStatus(): UpdateStatus {
    return this.status;
  }

  /**
   * Prepares the updater exactly once.
   *
   * The hardening happens here and is not configurable: no dev-config override, no
   * downgrade, no pre-release, no silent install on quit, and no logger that could write
   * feed responses to disk.
   */
  private async prepare(feedUrl: string): Promise<AutoUpdaterLike> {
    if (this.updater) return this.updater;
    const updater = await this.deps.loadUpdater();
    updater.forceDevUpdateConfig = false;
    updater.allowDowngrade = false;
    updater.allowPrerelease = false;
    updater.autoDownload = true;
    // Applying an update is always an explicit user action.
    updater.autoInstallOnAppQuit = false;
    updater.logger = null;
    updater.setFeedURL({ provider: 'generic', url: feedUrl });

    updater.on('update-available', (payload) => {
      this.set({
        state: 'available',
        message: 'An update is available.',
        version: versionOf(payload)
      });
    });
    updater.on('update-not-available', () => {
      this.set({ state: 'idle', message: 'The app is up to date.', percent: undefined });
    });
    updater.on('download-progress', (payload) => {
      this.set({
        state: 'downloading',
        message: 'Downloading the update in the background…',
        percent: percentOf(payload)
      });
    });
    updater.on('update-downloaded', (payload) => {
      this.set({
        state: 'downloaded',
        message: 'An update is ready. Restart to apply it.',
        version: versionOf(payload),
        percent: 100
      });
    });
    updater.on('error', (payload) => {
      // A failed check must never take the app down, and the raw error may echo the feed
      // URL or a server body, so only a redacted, bounded message is surfaced.
      this.set({ state: 'error', message: updateErrorMessage(payload) });
    });

    this.updater = updater;
    return updater;
  }

  /**
   * Checks the feed, downloading in the background when one is offered.
   *
   * Resolves with a status in every path — a disabled updater, a network failure, and a
   * missing `electron-updater` module all become messages rather than exceptions.
   */
  async check(): Promise<UpdateStatus> {
    if (this.inFlight) return this.inFlight;
    const run = async (): Promise<UpdateStatus> => {
      const policy = await this.deps.getPolicy();
      if (!policy.enabled || !policy.feedUrl) {
        return this.set({
          state: 'disabled',
          message: policy.reason,
          enabled: false,
          percent: undefined
        });
      }
      this.set({ state: 'checking', message: 'Checking for updates…', enabled: true });
      try {
        const updater = await this.prepare(policy.feedUrl);
        await updater.checkForUpdates();
        if (this.status.state === 'checking') {
          this.set({ state: 'idle', message: 'Checked for updates.' });
        }
      } catch (error) {
        this.set({ state: 'error', message: updateErrorMessage(error) });
      }
      return this.set({ checkedAt: this.now() });
    };
    this.inFlight = run().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  /**
   * Restarts into a downloaded update.
   *
   * Refused unless an update has actually finished downloading, so the renderer cannot
   * trigger a restart at an arbitrary moment.
   */
  restartAndInstall(): UpdateStatus {
    if (this.status.state !== 'downloaded' || !this.updater) {
      return this.set({ message: 'No downloaded update is ready to install.' });
    }
    this.updater.quitAndInstall(false, true);
    return this.status;
  }
}
