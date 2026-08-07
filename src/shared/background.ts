// Background execution rules (US-1603).
//
// Shared because the same two facts have to be told the same way in two places: the main
// process decides whether closing the window ends the session, and the renderer has to
// state plainly what the toggle just did. A settings page that describes background
// execution differently from how the app behaves is the failure this module prevents.
//
// Pure text and pure decisions. Nothing here starts, stops or schedules anything.
import type { AgentSchedule } from './types';

/** How many schedules are actually armed. A paused schedule is not running anywhere. */
function activeCount(schedules: readonly AgentSchedule[]): number {
  return schedules.filter((schedule) => schedule.enabled).length;
}

/** Tray tooltip: says what is still running, so the mode is never merely an icon. */
export function backgroundTooltip(schedules: readonly AgentSchedule[]): string {
  const active = activeCount(schedules);
  if (active === 0) return 'Agent Control Panel — running in the background, no schedule is on.';
  return active === 1
    ? 'Agent Control Panel — 1 schedule is running in the background.'
    : `Agent Control Panel — ${active} schedules are running in the background.`;
}

/**
 * What the last window closing should do.
 *
 * Off, this is the behaviour the app already had: quit everywhere except macOS, where a
 * running app with no window is normal. On, it never quits — but only because a tray item
 * is on screen offering a way back and a way out.
 */
export function quitOnLastWindowClosed(input: { enabled: boolean; platform: string }): boolean {
  if (input.enabled) return false;
  return input.platform !== 'darwin';
}

/**
 * One sentence of plain truth for the settings panel, so what the toggle actually does is
 * stated rather than implied — including the consequence of leaving it off, which is that
 * schedules stop when the window closes.
 */
export function describeBackground(input: {
  enabled: boolean;
  schedules: readonly AgentSchedule[];
}): string {
  const active = activeCount(input.schedules);
  if (!input.enabled) {
    if (active === 0) {
      return 'Closing the window quits the app. No schedule is on, so nothing would run anyway.';
    }
    return `Closing the window quits the app, so ${
      active === 1 ? 'the 1 schedule that is on stops' : `the ${active} schedules that are on stop`
    } until you open it again. Occurrences missed while it is closed are counted at the next launch, not replayed.`;
  }
  if (active === 0) {
    return 'The app keeps running after you close the window, and a tray item stays on screen. No schedule is on, so nothing is being run.';
  }
  return `The app keeps running after you close the window, so ${
    active === 1 ? '1 schedule keeps firing' : `${active} schedules keep firing`
  }. A tray item stays on screen the whole time; use it to open the window again or to quit.`;
}

/**
 * States what a schedule lost while the app was closed, or `null` when it lost nothing.
 *
 * The count is deliberately paired with the coalescing rule in the same breath: a user who
 * is told "14 runs were missed" and then sees one run needs to know that was the design and
 * not a second failure.
 */
export function describeMissedRuns(
  schedule: Pick<AgentSchedule, 'missedRuns' | 'missedSince'>,
  format: (at: number) => string
): string | null {
  const missed = schedule.missedRuns ?? 0;
  if (missed <= 0) return null;
  const since = schedule.missedSince ? ` The first was due ${format(schedule.missedSince)}.` : '';
  if (missed === 1) {
    return `1 run was missed while the app was closed and was caught up at launch.${since}`;
  }
  return `${missed} runs were missed while the app was closed. They were caught up as a single run at launch, not replayed.${since}`;
}
