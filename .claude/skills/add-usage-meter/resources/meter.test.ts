import fs from 'fs';
import path from 'path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { METER_FILE, runMeter } from './meter.js';

// Hand-built payloads, not recordings. Their shape follows the status line docs (both windows, each
// with `used_percentage` and `resets_at` in Unix seconds) and the 2026-12-15 probe of Claude Code
// 2.1.335, whose payload had `version` and, once a prompt was sent, `rate_limits.seven_day` only.
const NOW = new Date('2026-12-15T19:12:40.000Z');
const AT = NOW.toISOString();
const RESETS = 1797426000; // 2026-12-16T13:00:00Z
const PAST = 1796821200; // 2026-12-09T13:00:00Z, before NOW
const BOTH_WINDOWS = {
  session_id: 'not-for-the-file',
  version: '2.1.335',
  model: { id: 'claude-haiku-5-5' },
  cost: { total_cost_usd: 0.01 },
  rate_limits: {
    seven_day: { used_percentage: 21, resets_at: RESETS, extra: 'not-for-the-file' },
    five_hour: { used_percentage: 4, resets_at: RESETS - 43200 },
    seven_day_opus: { used_percentage: 9, resets_at: RESETS },
  },
};
const NO_LIMITS = { session_id: 's', version: '2.1.335', model: { id: 'claude-haiku-5-5' } };
const SEVEN_DAY_ONLY = { version: '2.1.335', rate_limits: { seven_day: { used_percentage: 21, resets_at: RESETS } } };

let outDir: string;
beforeEach(() => {
  outDir = fs.mkdtempSync(path.join(process.env.TEST_TMP as string, 'usage-meter-'));
});

function run(payload: unknown, dir = outDir) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return {
    line: runMeter(text, dir, NOW),
    file: () => JSON.parse(fs.readFileSync(path.join(dir, METER_FILE), 'utf8')),
  };
}

describe('usage meter', () => {
  it('writes both windows from named fields only, timed by its own clock', () => {
    const { line, file } = run(BOTH_WINDOWS);
    expect(file()).toStrictEqual({
      status: 'ok',
      numbers_as_of: AT,
      seven_day: { used_percent: 21, resets_at: '2026-12-16T13:00:00.000Z' },
      five_hour: { used_percent: 4, resets_at: '2026-12-16T01:00:00.000Z' },
      read_at: AT,
      claude_code_version: '2.1.335',
      fable_used_percent: 'unavailable',
    });
    expect(line).toBe('usage: 7d 21%');
    expect(fs.readdirSync(outDir)).toEqual([METER_FILE]);
  });

  it.each([
    ['left out', SEVEN_DAY_ONLY],
    ['null', { rate_limits: { ...SEVEN_DAY_ONLY.rate_limits, five_hour: null } }],
  ])('writes the seven-day row and five_hour "absent" when the five-hour window is %s', (_name, payload) => {
    const { file } = run(payload);
    expect(file().seven_day).toStrictEqual({ used_percent: 21, resets_at: '2026-12-16T13:00:00.000Z' });
    expect(file().five_hour).toBe('absent');
  });

  it.each([
    ['the payload has no rate_limits', NO_LIMITS],
    [
      'the seven-day reset has passed',
      { version: '2.1.335', rate_limits: { seven_day: { used_percentage: 21, resets_at: PAST } } },
    ],
  ])('replaces a good number with "unavailable" when %s', (_name, payload) => {
    run(BOTH_WINDOWS);
    const { line, file } = run(payload);
    expect(file()).toStrictEqual({
      status: 'unavailable',
      unavailable_since: AT,
      read_at: AT,
      claude_code_version: '2.1.335',
      fable_used_percent: 'unavailable',
    });
    expect(line).toBe('usage: unavailable');
  });

  it.each([
    ['a reply that is not JSON', 'not json'],
    [
      'a seven-day percent that is not a number',
      { rate_limits: { seven_day: { used_percentage: '21', resets_at: RESETS } } },
    ],
    [
      'a seven-day percent past the number range',
      '{"rate_limits":{"seven_day":{"used_percentage":1e400,"resets_at":1797426000}}}',
    ],
    [
      'a reset time that is not a number',
      { rate_limits: { seven_day: { used_percentage: 21, resets_at: String(RESETS) } } },
    ],
    ['a reset time past the number range', '{"rate_limits":{"seven_day":{"used_percentage":21,"resets_at":1e400}}}'],
    [
      'a reset time past the date range',
      { rate_limits: { seven_day: { used_percentage: 21, resets_at: RESETS * 1e6 } } },
    ],
    [
      'a five-hour window with no reset time',
      { rate_limits: { ...SEVEN_DAY_ONLY.rate_limits, five_hour: { used_percentage: 0 } } },
    ],
  ])('reads %s as unavailable, never as zero', (_name, payload) => {
    const { line, file } = run(payload);
    expect(file()).toStrictEqual({
      status: 'unavailable',
      unavailable_since: AT,
      read_at: AT,
      claude_code_version: 'unknown',
      fable_used_percent: 'unavailable',
    });
    expect(line).toBe('usage: unavailable');
  });

  it('writes each run through its own temp file in the same folder', () => {
    const rename = vi.spyOn(fs, 'renameSync');
    run(SEVEN_DAY_ONLY);
    run(SEVEN_DAY_ONLY);
    const [first, second] = rename.mock.calls.map(([from]) => String(from));
    rename.mockRestore();
    expect(first).not.toBe(second);
    expect([path.dirname(first), path.dirname(second)]).toEqual([outDir, outDir]);
  });

  it('still returns the line, and leaves no temp file, when the write fails', () => {
    fs.mkdirSync(path.join(outDir, METER_FILE));
    expect(run(SEVEN_DAY_ONLY).line).toBe('usage: 7d 21% (not written)');
    expect(fs.readdirSync(outDir)).toEqual([METER_FILE]);
  });
});
