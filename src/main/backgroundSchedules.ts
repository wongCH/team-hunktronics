// Keeping schedules running while the window is closed (US-1603).
//
// There is no separate daemon, no launch agent and no service account. The "background
// agent" is this same app, kept alive by a tray control after its last window closes —
// which is what keeps the local-first and credential boundaries exactly where they were:
// the keychain-backed vault, the schedules file and the database are still opened by one
// process, on this machine, under this user.
//
// An agent that acts while nobody is watching is its own consent, so the mode is off by
// default and every visible part of it — the tray item, its menu, the settings panel —
// exists so it can never be running unnoticed. The wording and the close-behaviour rule
// live in `@shared/background`, so the settings page cannot describe this differently from
// how the app actually behaves.
import { quitOnLastWindowClosed } from '@shared/background';

/**
 * A 16x16 clock glyph, black on transparent, carried as base64 so the repository holds no
 * binary asset and the icon cannot go missing from a packaged build. It is used as a macOS
 * template image, so the menu bar recolours it for light and dark automatically.
 */
export const TRAY_ICON_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAoElEQVR42q1TwQnAIAzM2zHcxgkE' +
  '5+qvi3SFjuAGOkGhFNoI97ASbUp7cIhngpcYiWQYpmMGrIaUsMyZmZiZGbEm6HaU7JCwMH1z5qFH' +
  'xIk3l8Op0aV9lJzMuKHFJmgL4m8NS4Ltgl3QPOJNXXvu9OXo6LnuRUBdEk64KKWslR6R9+iANA5G' +
  'PSBND0avQJpXGM0Baefg8yT+8hd++Y2vcQEnZTXDaP1Y5AAAAABJRU5ErkJggg==';

/**
 * The Electron surface background mode is allowed to touch, injected so the policy below
 * can be tested without an app instance. Deliberately tiny: showing a tray item and
 * nothing else. No login item is registered, so turning the mode on cannot outlive a
 * reboot the user did not ask it to survive.
 */
export interface BackgroundHost {
  setTray(visible: boolean, tooltip: string): void;
}

/**
 * Holds the current background mode and applies changes to the host exactly once.
 *
 * Idempotent on purpose: the setting is re-applied whenever the renderer saves anything,
 * and creating a second tray item for the same state would leave an orphan icon that
 * nothing can remove.
 */
export class BackgroundMode {
  private on = false;

  constructor(private readonly host: BackgroundHost) {}

  get enabled(): boolean {
    return this.on;
  }

  /** Turns the mode on or off. Returns true when the state actually changed. */
  apply(enabled: unknown, tooltip = 'Agent Control Panel'): boolean {
    // Only an explicit `true` turns this on: a truthy string from a corrupt settings file
    // must not leave an agent running unattended.
    const next = enabled === true;
    if (next === this.on) return false;
    this.on = next;
    this.host.setTray(next, tooltip);
    return true;
  }

  /** Updates what the tray says, without touching whether the tray is shown. */
  refresh(tooltip: string): void {
    if (!this.on) return;
    this.host.setTray(true, tooltip);
  }

  /** True when the last window closing should quit the app on this platform. */
  quitOnLastWindowClosed(platform: string): boolean {
    return quitOnLastWindowClosed({ enabled: this.on, platform });
  }
}
