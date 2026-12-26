import fs from 'fs';
import path from 'path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { METER_FILE, writeReading } from './meter.js';
import { readingFromUsageReport } from './usage-report.js';

// A real reply of Claude Code 2.1.353 to `claude -p "/usage" --output-format stream-json --verbose
// --no-session-persistence`, captured where the meter reads it (piped from cmd.exe into wsl.exe):
// its init, usage and result events, with ids and money replaced (see the skill's
// resources/usage-report.fixture.md). Its session cost and extra-usage spend are 3.17, 4200 and 1337.
const FIXTURE = fs.readFileSync(new URL('./usage-report.fixture.jsonl', import.meta.url), 'utf8');
const NOW = new Date('2026-12-20T01:00:00.000Z');
const AT = NOW.toISOString();
const RESETS = '2026-12-23T13:00:00.000Z';
const PAST = '2026-12-20T00:59:59+00:00';
const ALL = {
  kind: 'weekly_all',
  group: 'weekly',
  percent: 44,
  resets_at: '2026-12-23T13:00:00+00:00',
  scope: null,
  severity: 'normal',
  is_active: true,
};
const FABLE = {
  ...ALL,
  kind: 'weekly_scoped',
  percent: 11,
  scope: { model: { display_name: 'Fable' }, surface: null },
};
const OPUS = { ...FABLE, percent: 60, scope: { model: { display_name: 'Opus' }, surface: null } };
const SESSION = { ...ALL, kind: 'session', group: 'session', percent: 7, resets_at: '2026-12-20T03:00:00+00:00' };
const OK = {
  status: 'ok',
  numbers_as_of: AT,
  seven_day: { used_percent: 44, resets_at: RESETS },
  five_hour: 'absent',
  fable_used_percent: 11,
  fable_resets_at: RESETS,
  read_at: AT,
  claude_code_version: '2.1.353',
};
const UNAVAILABLE = {
  status: 'unavailable',
  unavailable_since: AT,
  read_at: AT,
  claude_code_version: '2.1.353',
  fable_used_percent: 'unavailable',
};

type UsageEvent = { usage_report?: { rate_limits: { limits: unknown[] | null } | null } };

// The fixture with its usage event changed by `edit`.
function withReport(edit: (event: Required<UsageEvent>) => void): string {
  return FIXTURE.split('\n')
    .filter(Boolean)
    .map((line) => {
      const event = JSON.parse(line);
      if (event.usage_report) edit(event);
      return JSON.stringify(event) + '\n';
    })
    .join('');
}

function withRows(rows: unknown[] | null): string {
  return withReport((event) => {
    event.usage_report.rate_limits = { ...event.usage_report.rate_limits, limits: rows };
  });
}

let outDir: string;
beforeEach(() => {
  outDir = fs.mkdtempSync(path.join(process.env.TEST_TMP as string, 'usage-report-'));
});

function run(reply: string, now = NOW) {
  writeReading(outDir, readingFromUsageReport(reply, now));
  return JSON.parse(fs.readFileSync(path.join(outDir, METER_FILE), 'utf8'));
}

describe('usage meter, /usage reply', () => {
  it('writes the all-models and Fable weeks of a real reply from named fields only, timed by its own clock', () => {
    expect(run(FIXTURE)).toStrictEqual(OK);
    expect(fs.readdirSync(outDir)).toEqual([METER_FILE]);
  });

  it('writes a session row as five_hour', () => {
    expect(run(withRows([ALL, FABLE, SESSION])).five_hour).toStrictEqual({
      used_percent: 7,
      resets_at: '2026-12-20T03:00:00.000Z',
    });
  });

  it('passes over weekly rows scoped to no model or to a surface', () => {
    const surface = { ...FABLE, percent: 13, scope: { model: null, surface: { display_name: 'Claude Code' } } };
    expect(run(withRows([ALL, { ...FABLE, percent: 12, scope: null }, surface, FABLE]))).toStrictEqual(OK);
  });

  it('reads a week that resets exactly 7 days out and a session exactly 5 hours out', () => {
    const week = '2026-12-27T01:00:00.000Z';
    const reading = run(
      withRows([
        { ...ALL, resets_at: week },
        { ...SESSION, resets_at: '2026-12-20T06:00:00Z' },
      ]),
    );
    expect(reading.seven_day).toStrictEqual({ used_percent: 44, resets_at: week });
    expect(reading.five_hour).toStrictEqual({ used_percent: 7, resets_at: '2026-12-20T06:00:00.000Z' });
  });

  it.each([
    ['the session row has reset', PAST],
    ['the session row has a null reset', null],
  ])('writes five_hour "absent" when %s', (_name, resets) => {
    expect(run(withRows([ALL, FABLE, { ...SESSION, resets_at: resets }]))).toStrictEqual(OK);
  });

  it.each([
    ['there is no Fable row', [ALL]],
    ['another model has the only scoped row', [ALL, OPUS]],
    ["Fable's week has reset", [ALL, { ...FABLE, resets_at: PAST }]],
    ["Fable's week resets more than 7 days out", [ALL, { ...FABLE, resets_at: '2026-12-27T01:00:01Z' }]],
    ["Fable's only row is not a weekly one", [ALL, { ...FABLE, kind: 'session_scoped' }]],
  ])('writes the all-models week and Fable "unavailable" when %s', (_name, rows) => {
    const { fable_resets_at: _resets, ...rest } = OK;
    expect(run(withRows(rows))).toStrictEqual({ ...rest, fable_used_percent: 'unavailable' });
  });

  it.each([
    ['the only row is Fable', withRows([FABLE])],
    ['the only row is scoped to Opus', withRows([OPUS])],
    ['the all-models week has reset', withRows([{ ...ALL, resets_at: PAST }, FABLE])],
    ['the all-models week resets more than 7 days out', withRows([{ ...ALL, resets_at: '2026-12-27T01:00:01Z' }])],
    ['the all-models percent is not a number', withRows([{ ...ALL, percent: '44' }, FABLE])],
    ['the all-models reset is not a date', withRows([{ ...ALL, resets_at: 'Dec 23, 5am' }, FABLE])],
    ['a session row resets more than 5 hours out', withRows([ALL, { ...SESSION, resets_at: '2026-12-20T06:00:01Z' }])],
    ['the usage rows are null', withRows(null)],
    ['the plan rows could not be fetched', withReport((event) => (event.usage_report.rate_limits = null))],
    ['the reply has no usage_report', withReport((event) => delete (event as UsageEvent).usage_report)],
  ])('writes an unavailable reading, with no number, when %s', (_name, reply) => {
    expect(run(reply)).toStrictEqual(UNAVAILABLE);
  });

  it.each([
    ['an empty reply', ''],
    ["Claude Code's own error text", 'Error: Invalid API key · Please run /login\n'],
    ['a line that is JSON null', 'null\n' + FIXTURE],
    ['usage rows that are not a list', withRows({} as never)],
    ['a usage row that is null', withRows([null, ALL])],
  ])('reads %s as unavailable, never as zero', (_name, reply) => {
    expect(run(reply)).toStrictEqual({ ...UNAVAILABLE, claude_code_version: 'unknown' });
  });

  it('writes the version as unknown when it is not a string', () => {
    const reply = FIXTURE.replace('"claude_code_version":"2.1.353"', '"claude_code_version":{"x":1}');
    expect(run(reply)).toStrictEqual({ ...OK, claude_code_version: 'unknown' });
  });

  it('writes an ok reading over an unavailable file with no unavailable_since', () => {
    run('', new Date('2026-12-20T00:00:00.000Z'));
    expect(run(FIXTURE)).toStrictEqual(OK);
  });

  it('keeps the first unavailable time while the numbers stay gone', () => {
    run('', new Date('2026-12-20T00:00:00.000Z'));
    expect(run('')).toStrictEqual({
      ...UNAVAILABLE,
      unavailable_since: '2026-12-20T00:00:00.000Z',
      claude_code_version: 'unknown',
    });
  });

  it.each([
    ['an ok reading', () => run(FIXTURE, new Date('2026-12-20T00:00:00.000Z'))],
    ['a file that does not parse', () => fs.writeFileSync(path.join(outDir, METER_FILE), 'not json')],
  ])('takes its own time as unavailable_since over %s', (_name, before) => {
    before();
    expect(run('').unavailable_since).toBe(AT);
  });

  it('writes each run through its own temp file in the same folder', () => {
    const rename = vi.spyOn(fs, 'renameSync');
    run(FIXTURE);
    run(FIXTURE);
    const [first, second] = rename.mock.calls.map(([from]) => String(from));
    rename.mockRestore();
    expect(first).not.toBe(second);
    expect([path.dirname(first), path.dirname(second)]).toEqual([outDir, outDir]);
  });

  it('throws, and leaves no temp file, when the write fails', () => {
    fs.mkdirSync(path.join(outDir, METER_FILE));
    expect(() => writeReading(outDir, readingFromUsageReport(FIXTURE, NOW))).toThrow();
    expect(fs.readdirSync(outDir)).toEqual([METER_FILE]);
  });
});
