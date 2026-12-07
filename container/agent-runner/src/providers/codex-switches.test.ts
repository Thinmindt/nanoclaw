import { describe, expect, it } from 'bun:test';

import {
  compareSwitches,
  parseFeaturesList,
  readAllowedSwitches,
  readPinnedSwitches,
  readReportedSwitches,
} from './codex-switches.js';

describe('compareSwitches', () => {
  it('returns the reported names on neither list, and the listed names not reported', () => {
    expect(compareSwitches(['apps', 'fast_mode', 'new_switch'], ['apps', 'plugins'], ['fast_mode', 'gone'])).toEqual({
      unlisted: ['new_switch'],
      unreported: ['plugins', 'gone'],
    });
  });

  it('puts every pinned and allowed name in the second set when Codex reports none', () => {
    expect(compareSwitches([], ['apps'], ['fast_mode'])).toEqual({ unlisted: [], unreported: ['apps', 'fast_mode'] });
  });
});

describe('the switch lists beside the runner', () => {
  it('hold no name twice', () => {
    expect(() => readPinnedSwitches()).not.toThrow();
    expect(() => readAllowedSwitches()).not.toThrow();
  });

  it('allow no switch that is pinned', () => {
    const pinned = readPinnedSwitches();
    expect(Object.keys(readAllowedSwitches()).filter((name) => pinned.includes(name))).toEqual([]);
  });

  it('give every allowed switch a reason', () => {
    const without = Object.entries(readAllowedSwitches()).filter(([, reason]) => !(reason as string).trim());
    expect(without.map(([name]) => name)).toEqual([]);
  });

  it('cannot hold a name twice', () => {
    expect(() => readAllowedSwitches('"apps" = "one reason"\n"apps" = "another"\n')).toThrow(/redefine key 'apps'/);
  });

  it('count as pinned only the switches the requirements file sets false', () => {
    expect(readPinnedSwitches('[features]\napps = false\nimage_generation = true\n')).toEqual(['apps']);
  });
});

describe('readReportedSwitches', () => {
  const pages =
    (answers: Record<string, Record<string, unknown>>) =>
    async (cursor: string | null): Promise<Record<string, unknown>> =>
      answers[cursor ?? 'first'];

  it('follows nextCursor to the last page', async () => {
    const read = pages({
      first: { data: [{ name: 'apps' }], nextCursor: '1' },
      '1': { data: [{ name: 'plugins' }], nextCursor: null },
    });
    expect(await readReportedSwitches(read)).toEqual(['apps', 'plugins']);
  });

  it('fails on a key in the answer other than data and nextCursor', async () => {
    const read = pages({ first: { data: [], nextCursor: null, nextPageToken: 'x' } });
    await expect(readReportedSwitches(read)).rejects.toThrow('unknown keys: nextPageToken');
  });

  it('fails on a cursor it was given before', async () => {
    const read = pages({ first: { data: [], nextCursor: '1' }, '1': { data: [], nextCursor: '1' } });
    await expect(readReportedSwitches(read)).rejects.toThrow('repeated cursor "1"');
  });

  it('fails past the page cap', async () => {
    let page = 0;
    const read = async () => ({ data: [], nextCursor: String(++page) });
    await expect(readReportedSwitches(read)).rejects.toThrow('past 20 pages');
  });
});

describe('parseFeaturesList', () => {
  it('reads the name off each line', () => {
    const printed =
      'apps                       stable             false\nguardianv2.thread_context  under development  true\n';
    expect(parseFeaturesList(printed)).toEqual(['apps', 'guardianv2.thread_context']);
  });

  it('fails on a line that is not a name, a stage and a boolean', () => {
    expect(() => parseFeaturesList('apps  stable  false\nWARNING: unknown feature key in config\n')).toThrow(
      'not a switch: "WARNING: unknown feature key in config"',
    );
  });
});
