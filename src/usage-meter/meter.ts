/**
 * The usage meter's file: the named fields agents can read, and the write that puts them in place.
 * `usage-report.ts` builds the reading; the hourly task's entry, `usage-report-main.ts`, writes it.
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
 * even when a run by hand meets the task's. A failed write or rename removes its temp file.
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
