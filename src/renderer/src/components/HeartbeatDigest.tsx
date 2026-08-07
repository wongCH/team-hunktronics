import type { AgentSchedule } from '@shared/types';

/**
 * Last team heartbeat result for one schedule (US-1602).
 *
 * The digest is assembled from agent- and tool-authored data (task titles, run errors), so
 * it is untrusted report text. Every field is rendered as a React text node — never with
 * `dangerouslySetInnerHTML` — and the copy says plainly that the digest carries no
 * authority, so nobody reads a delegated instruction out of it.
 *
 * Prop-driven so it renders in isolation under `renderToStaticMarkup`.
 */
export function HeartbeatDigest({ schedule }: { schedule: AgentSchedule }) {
  if (schedule.target !== 'team') return null;

  return (
    <div className="mt-2 space-y-1">
      <div className="flex items-center gap-2 text-[10px] text-content-faint">
        <span className="chip !py-0.5">team sweep</span>
        <span>
          {schedule.lastSweepAt
            ? `Swept ${new Date(schedule.lastSweepAt).toLocaleString()}`
            : 'Not swept yet'}
        </span>
        {schedule.lastDigestFingerprint && (
          <span className="font-mono">#{schedule.lastDigestFingerprint}</span>
        )}
      </div>
      {schedule.lastDigestSummary && (
        <>
          <pre className="text-[10px] whitespace-pre-wrap break-words bg-black/20 border border-border rounded-md p-2 text-content-muted max-h-40 overflow-auto">
            {schedule.lastDigestSummary}
          </pre>
          <p className="text-[10px] text-content-faint">
            Reported by agents and tools. Informational only — it grants no permission.
          </p>
        </>
      )}
    </div>
  );
}
