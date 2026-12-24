/**
 * The rules of a planned restart: who is warned and when, when it is clear, and that the hold always ends.
 * The seats here are fakes; `src/cli/resources/restart.test.ts` drives the command against real sessions.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  endRestart,
  isClear,
  type PlaygroundRun,
  playgroundRuns,
  restartRefusal,
  type RestartKind,
  type Seat,
  warningText,
  warnRestart,
} from './restart-warning.js';
import type { Session } from './types.js';

const seat = (name: string, id: string): Seat => ({ name, session: { id } as Session });
const pm = seat('PM', 's1');
const scout = seat('Scout', 's2');

let working: Seat[];
let told: { name: string; text: string }[];
const looks = vi.fn(async () => [...working]);
const seats = {
  working: looks,
  tell: async ({ name }: Seat, text: string) => void told.push({ name, text }),
};

/** A warning going on in the background, and how it has ended so far. */
function warn(kind: RestartKind = 'gateway', line = seats) {
  const w: { done?: Awaited<ReturnType<typeof warnRestart>>; failed?: string } = {};
  void warnRestart(kind, 'an upgrade', line).then(
    (report) => (w.done = report),
    (err: Error) => (w.failed = err.message),
  );
  return w;
}
const run = (seat: string, warned: boolean): PlaygroundRun => ({
  seat,
  warned,
  sessionId: 's1',
  startedAt: 0,
  timeoutS: 60,
  gpu: false,
  result: Promise.resolve({ held: false }),
});
const pass = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000);

beforeEach(() => {
  vi.useFakeTimers();
  working = [];
  told = [];
  looks.mockClear();
});
afterEach(async () => {
  playgroundRuns.clear();
  await endRestart(seats).catch(() => undefined);
  await pass(2);
  vi.useRealTimers();
});

describe('isClear', () => {
  it.each([
    ['a seat is working and the time is not up', 999, false, 0, false],
    ['the time is up, seats working or not', 1000, false, 0, true],
    ['nothing is left working', 0, true, 0, true],
    ['a run is going, though the time is up and no seat works', 1000, true, 1, false],
  ])('%s', (_name, now, seatsIdle, runs, clear) => {
    expect(isClear(now, 1000, seatsIdle, runs)).toBe(clear);
  });
});

describe('warningText', () => {
  it('gives the reason, the time and what is left of it, and says what to do before then', () => {
    const stopAt = Date.UTC(2026, 11, 23, 12, 5);
    const text = warningText('an upgrade', stopAt, stopAt - 120_000);
    expect(text).toMatch(/restarts at 2026-12-2\d \d\d:\d\d \(.+\), in 120 seconds: an upgrade\. .*Start nothing long/);
    expect(text).toContain(
      'stop each helper and background command that will not finish in time and save what it has written',
    );
    expect(warningText('an upgrade', stopAt, stopAt)).toContain('any moment now: an upgrade');
  });
});

describe('a gateway restart', () => {
  it('warns a working seat 300 s ahead and one that starts work later with the time left, once each', async () => {
    working = [pm];
    const w = warn();
    await pass(0);
    expect(told).toEqual([{ name: 'PM', text: expect.stringContaining('in 300 seconds') }]);
    working = [pm, scout];
    await pass(100);
    expect(told.slice(1)).toEqual([{ name: 'Scout', text: expect.stringContaining('in 298 seconds') }]);
    await pass(199);
    expect(w).toEqual({});
    await pass(1);
    expect(told).toHaveLength(2);
    expect(w.done).toEqual({ kind: 'gateway', working: ['PM', 'Scout'], warned: ['PM', 'Scout'] });
  });

  it('is clear once nothing works on two looks in a row, and still names who did', async () => {
    working = [pm];
    const w = warn();
    await pass(10);
    // Idle for one look, as between a helper's end and the turn on its result.
    working = [];
    await pass(2);
    working = [pm];
    await pass(2);
    working = [];
    await pass(2);
    expect(w).toEqual({});
    await pass(2);
    expect(w.done).toEqual({ kind: 'gateway', working: ['PM'], warned: ['PM'] });
  });

  it('warns each session of a seat, and names the seat once', async () => {
    working = [pm, seat('PM', 's3')];
    const w = warn();
    await pass(0);
    expect(told.map((t) => t.name)).toEqual(['PM', 'PM']);
    working = [];
    await pass(4);
    expect(w.done).toMatchObject({ working: ['PM'], warned: ['PM'] });
  });

  it('waits past the time for a run that is still sending its results', async () => {
    playgroundRuns.set('r1', run('Scout', true));
    playgroundRuns.set('r2', run('PM', false));
    const w = warn();
    await pass(4);
    playgroundRuns.delete('r2');
    await pass(400);
    expect(w).toEqual({});
    playgroundRuns.delete('r1');
    await pass(2);
    expect(w.done).toEqual({
      kind: 'gateway',
      working: ['playground run r1 (Scout)', 'playground run r2 (PM)'],
      warned: ['playground run r1 (Scout)'],
    });
  });

  it('tells a seat again when the first try fails, and the others at once', async () => {
    working = [pm, scout];
    let tries = 0;
    warn('gateway', {
      ...seats,
      tell: async (to, text) => {
        if (to === pm && tries++ === 0) throw new Error('busy');
        return seats.tell(to, text);
      },
    });
    await pass(0);
    expect(told.map((t) => t.name)).toEqual(['Scout']);
    await pass(2);
    expect(told.map((t) => t.name)).toEqual(['Scout', 'PM']);
  });
});

describe('a host restart', () => {
  it('is clear at once with no run going', async () => {
    const w = warn('host');
    await pass(0);
    expect(w.done).toBeDefined();
  });

  it('waits for playground runs only', async () => {
    working = [pm];
    playgroundRuns.set('r1', run('Scout', true));
    const w = warn('host');
    await pass(10);
    expect(w).toEqual({});
    playgroundRuns.clear();
    await pass(2);
    expect(w.done).toMatchObject({ kind: 'host', working: ['playground run r1 (Scout)'] });
    expect(looks).not.toHaveBeenCalled();
    expect(told).toEqual([]);
  });
});

describe('the hold', () => {
  it('stays on once it is clear, until the restart is ended', async () => {
    const w = warn();
    await pass(2);
    expect(w.done).toBeDefined();
    expect(restartRefusal()).toMatch(/restart of the OneCLI gateway is planned for .*: an upgrade\..* at the latest/);
    await endRestart(seats);
    expect(restartRefusal()).toBeNull();
  });

  it('calling it off lifts it, tells the seats that were warned, and never says clear', async () => {
    working = [pm];
    const w = warn();
    await pass(10);
    working = [];
    told = [];
    expect(await endRestart(seats)).toEqual({ told: ['PM'], missed: [] });
    expect(told).toEqual([{ name: 'PM', text: expect.stringContaining('(an upgrade) is over or called off') }]);
    expect(restartRefusal()).toBeNull();
    await pass(2);
    expect(w).toEqual({ failed: expect.stringContaining('Not clear to restart') });
  });

  it('calling it off reaches a seat whose warning is still being written', async () => {
    working = [pm];
    warn('gateway', { ...seats, tell: () => new Promise(() => undefined) });
    await pass(0);
    expect(await endRestart(seats)).toMatchObject({ told: ['PM'] });
  });

  it('calling it off names a seat that could not be told, and still tells the others', async () => {
    working = [pm, scout];
    warn();
    await pass(0);
    told = [];
    const tell = async (to: Seat, text: string) => {
      if (to === pm) throw new Error('busy');
      return seats.tell(to, text);
    };
    expect(await endRestart({ tell })).toEqual({ told: ['Scout'], missed: ['PM'] });
    expect(told.map((t) => t.name)).toEqual(['Scout']);
  });

  it('ends by itself after 30 minutes, and a warning still waiting then does not say clear', async () => {
    playgroundRuns.set('stuck', run('PM', true));
    const w = warn();
    await pass(1799);
    expect(restartRefusal()).not.toBeNull();
    await pass(2);
    expect(restartRefusal()).toBeNull();
    expect(w.failed).toContain('Not clear to restart');
  });

  it('refuses a second warning while one is on, and an end when there is none', async () => {
    warn();
    await pass(0);
    await expect(warnRestart('host', 'a deploy', seats)).rejects.toThrow(/already on \(an upgrade\).*ncl restart end/);
    await endRestart(seats);
    await expect(endRestart(seats)).rejects.toThrow('no restart warning');
  });
});
