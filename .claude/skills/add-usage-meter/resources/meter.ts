/**
 * The usage meter: turns the JSON a Claude Code status line command is handed on stdin into a small
 * file of named fields that agents can read, and returns the text the status line shows.
 */
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';

export const METER_FILE = 'usage.json';

export type Row = { used_percent: number; resets_at: string };

type Common = { read_at: string; claude_code_version: string };

type NoFable = { fable_used_percent: 'unavailable' };

type Fable = { fable_used_percent: number; fable_resets_at: string };

export type Reading =
  | ({ status: 'ok'; numbers_as_of: string; seven_day: Row; five_hour: Row | 'absent' } & (Fable | NoFable) & Common)
  | ({ status: 'unavailable'; unavailable_since: string } & NoFable & Common);

// A window the payload leaves out or sets to null is 'absent', and so is one whose reset time has
// passed: Claude Code drops a window once it resets, and its old percent is no longer the week's.
// A window that is there but not in the documented shape (finite numbers, a reset time a date can
// hold) is null, which makes the whole reading unavailable: a malformed window is never read as zero.
function windowFrom(value: unknown, now: Date): Row | 'absent' | null {
  if (value === undefined || value === null) return 'absent';
  const { used_percentage: used, resets_at: resets } = value as { used_percentage?: unknown; resets_at?: unknown };
  if (!Number.isFinite(used) || !Number.isFinite(resets)) return null;
  const resetsAt = new Date((resets as number) * 1000);
  if (Number.isNaN(resetsAt.getTime())) return null;
  if (resetsAt <= now) return 'absent';
  return { used_percent: used as number, resets_at: resetsAt.toISOString() };
}

/**
 * Builds the reading from named fields only, so nothing else in the payload reaches the file. Both
 * times are `now`, the writer's clock, never a time from the payload. With no current seven-day
 * window (no `rate_limits` before a session's first prompt; an expired login is assumed to look the
 * same) the reading is unavailable and carries no number.
 */
export function readingFrom(stdinText: string, now: Date): Reading {
  let payload: { version?: unknown; rate_limits?: { seven_day?: unknown; five_hour?: unknown } } | null;
  try {
    payload = JSON.parse(stdinText);
  } catch {
    payload = null;
  }
  const at = now.toISOString();
  const common: Common & NoFable = {
    read_at: at,
    claude_code_version: typeof payload?.version === 'string' ? payload.version : 'unknown',
    fable_used_percent: 'unavailable',
  };
  const sevenDay = windowFrom(payload?.rate_limits?.seven_day, now);
  const fiveHour = windowFrom(payload?.rate_limits?.five_hour, now);
  if (sevenDay === null || sevenDay === 'absent' || fiveHour === null) {
    return { status: 'unavailable', unavailable_since: at, ...common };
  }
  return { status: 'ok', numbers_as_of: at, seven_day: sevenDay, five_hour: fiveHour, ...common };
}

export function statusLine(reading: Reading): string {
  return reading.status === 'ok' ? `usage: 7d ${reading.seven_day.used_percent}%` : 'usage: unavailable';
}

// An unavailable reading that replaces an unavailable file keeps that file's `unavailable_since`, so
// it says how long the numbers have been gone. Over an ok file, or none, or one that does not parse,
// it keeps the reading's own time.
function carriedOver(outDir: string, reading: Reading): Reading {
  if (reading.status !== 'unavailable') return reading;
  let previous: { status?: unknown; unavailable_since: string } | null = null;
  try {
    previous = JSON.parse(fs.readFileSync(path.join(outDir, METER_FILE), 'utf8'));
  } catch {
    // missing or unparsable: the reading's own time stands
  }
  return previous?.status === 'unavailable' ? { ...reading, unavailable_since: previous.unavailable_since } : reading;
}

/**
 * Writes a uniquely named temp file and renames it into place, so a reader never sees half a file,
 * even with two sessions writing at once. A failed write or rename removes its temp file.
 */
export function writeReading(outDir: string, reading: Reading): void {
  const temp = path.join(outDir, `.${METER_FILE}.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temp, JSON.stringify(carriedOver(outDir, reading), null, 2) + '\n');
    fs.renameSync(temp, path.join(outDir, METER_FILE));
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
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
