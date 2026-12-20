/**
 * The usage meter's reader for Claude Code's `/usage` reply: turns the stream-json output of
 * `claude -p "/usage"` into the same reading the status line writes, with Fable's weekly row too. It
 * reads only the reply's structured twin, `usage_report` (marked experimental by Claude Code), and
 * classifies each row on its `kind`, never on the text a person sees.
 */
import type { Reading, Row } from './meter.js';

const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;
const SESSION = 5 * HOUR;

type ReportRow = {
  kind?: unknown;
  percent?: unknown;
  resets_at?: unknown;
  scope?: { model?: { display_name?: unknown } | null } | null;
};

type ReplyEvent = {
  claude_code_version?: string;
  usage_report?: { rate_limits?: { limits?: ReportRow[] | null } | null };
};

// A row the reply leaves out is 'absent', and so is one whose reset has passed (a null reset, the
// documented "no window", reads as 1970, so as passed): its percent is no longer the window's. A row
// with a percent that is not a number, a reset no date can hold, or a reset further out than its
// window is long is null, which is never read as a number.
function rowFrom(row: ReportRow | undefined, now: Date, windowMs: number): Row | 'absent' | null {
  if (row === undefined) return 'absent';
  const resetsAt = new Date(row.resets_at as string);
  if (!Number.isFinite(row.percent) || Number.isNaN(resetsAt.getTime())) return null;
  if (resetsAt <= now) return 'absent';
  if (resetsAt.getTime() - now.getTime() > windowMs) return null;
  return { used_percent: row.percent as number, resets_at: resetsAt.toISOString() };
}

/**
 * Builds the reading from named fields only: the session's cost, the extra-usage spend and the reply
 * text never reach it. Both times are `now`, the writer's clock, never a time from the reply. With no
 * current all-models week, or a session row that cannot be read, the reading is unavailable and
 * carries no number; a Fable row that is missing or cannot be read makes only Fable unavailable. A
 * reply of any shape the code does not expect throws inside the `try`, and reads as unavailable.
 */
export function readingFromUsageReport(replyText: string, now: Date): Reading {
  const at = now.toISOString();
  const unavailable = (claude_code_version: string): Reading => ({
    status: 'unavailable',
    unavailable_since: at,
    read_at: at,
    claude_code_version,
    fable_used_percent: 'unavailable',
  });
  try {
    const events: ReplyEvent[] = replyText
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    // The init event is the one that carries the version.
    const claude_code_version =
      events.find((event) => typeof event.claude_code_version === 'string')?.claude_code_version ?? 'unknown';
    const report = events.find((event) => event.usage_report)?.usage_report;
    const rows = report?.rate_limits?.limits ?? [];

    const sevenDay = rowFrom(
      rows.find((row) => row.kind === 'weekly_all'),
      now,
      WEEK,
    );
    const fiveHour = rowFrom(
      rows.find((row) => row.kind === 'session'),
      now,
      SESSION,
    );
    const fable = rowFrom(
      rows.find((row) => row.kind === 'weekly_scoped' && row.scope?.model?.display_name === 'Fable'),
      now,
      WEEK,
    );
    if (sevenDay === null || sevenDay === 'absent' || fiveHour === null) return unavailable(claude_code_version);
    const fableKeys =
      fable === null || fable === 'absent'
        ? { fable_used_percent: 'unavailable' as const }
        : { fable_used_percent: fable.used_percent, fable_resets_at: fable.resets_at };
    return {
      status: 'ok',
      numbers_as_of: at,
      seven_day: sevenDay,
      five_hour: fiveHour,
      ...fableKeys,
      read_at: at,
      claude_code_version,
    };
  } catch {
    return unavailable('unknown');
  }
}
