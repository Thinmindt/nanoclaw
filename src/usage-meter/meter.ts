/**
 * The usage meter: turns the JSON a Claude Code status line command is handed on stdin into a small
 * file of named fields that agents can read, and returns the text the status line shows.
 */
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';

export const METER_FILE = 'usage.json';

type Row = { used_percent: number; resets_at: string };

type Common = { read_at: string; claude_code_version: string; fable_used_percent: 'unavailable' };

export type Reading =
  | ({ status: 'ok'; numbers_as_of: string; seven_day: Row; five_hour: Row | 'absent' } & Common)
  | ({ status: 'unavailable'; unavailable_since: string } & Common);

// A window the payload leaves out is 'absent'. One that is there but not in the documented shape
// is null, which makes the whole reading unavailable: a malformed window is never read as zero.
function windowFrom(value: unknown): Row | 'absent' | null {
  if (value === undefined) return 'absent';
  const w = value as { used_percentage?: unknown; resets_at?: unknown } | null;
  if (typeof w?.used_percentage !== 'number' || typeof w.resets_at !== 'number') return null;
  return { used_percent: w.used_percentage, resets_at: new Date(w.resets_at * 1000).toISOString() };
}

/**
 * Builds the reading from named fields only, so nothing else in the payload reaches the file. Both
 * times are `now`, the writer's clock, never a time from the payload. With no seven-day window (no
 * `rate_limits` before a session's first prompt, or an expired login) the reading is unavailable
 * and carries no number.
 */
export function readingFrom(stdinText: string, now: Date): Reading {
  let payload: { version?: unknown; rate_limits?: { seven_day?: unknown; five_hour?: unknown } } | null;
  try {
    payload = JSON.parse(stdinText);
  } catch {
    payload = null;
  }
  const at = now.toISOString();
  const common: Common = {
    read_at: at,
    claude_code_version: typeof payload?.version === 'string' ? payload.version : 'unknown',
    fable_used_percent: 'unavailable',
  };
  const sevenDay = windowFrom(payload?.rate_limits?.seven_day);
  const fiveHour = windowFrom(payload?.rate_limits?.five_hour);
  if (sevenDay === null || sevenDay === 'absent' || fiveHour === null) {
    return { status: 'unavailable', unavailable_since: at, ...common };
  }
  return { status: 'ok', numbers_as_of: at, seven_day: sevenDay, five_hour: fiveHour, ...common };
}

export function statusLine(reading: Reading): string {
  return reading.status === 'ok' ? `usage: 7d ${reading.seven_day.used_percent}%` : 'usage: unavailable';
}

/** Writes a uniquely named temp file and renames it into place, so a reader never sees half a file. */
export function writeReading(outDir: string, reading: Reading): void {
  const temp = path.join(outDir, `.${METER_FILE}.${randomUUID()}.tmp`);
  fs.writeFileSync(temp, JSON.stringify(reading, null, 2) + '\n');
  fs.renameSync(temp, path.join(outDir, METER_FILE));
}

/** One status line call. Never throws: a failed write still returns the line, marked not written. */
export function runMeter(stdinText: string, outDir: string, now: Date): string {
  const reading = readingFrom(stdinText, now);
  try {
    writeReading(outDir, reading);
    return statusLine(reading);
  } catch {
    return `${statusLine(reading)} (not written)`;
  }
}
