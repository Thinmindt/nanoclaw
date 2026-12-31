import fs from 'node:fs';

import { describe, expect, it } from 'vitest';

import { DAILY_TAP_CAP, decideTap, listTaps, localIsoTime, parseStatus, renderPlants } from './plants.js';
import { writeRefusal } from './server.js';

const status = parseStatus(
  JSON.stringify({
    plants: {
      pothos: { name: 'Pothos', last_water: '2026-12-08', due: '2026-12-19', confidence: 'rough' },
      fern: { name: 'Boston fern', last_water: null, due: null, confidence: 'guess' },
    },
    chores: { jars: { name: 'Cuttings jars' }, house: { name: 'Photo round' } },
    // The model's own copy of the tap shapes; it never widens the server's.
    taps: { plant_types: { water: null, check: ['wet'], fertilize: null } },
  }),
);

const ts = '2026-12-19T16:20:05-08:00';
const today = ts.slice(0, 10);

/** One tap's decision, at the time of a stamp in this zone. */
const decide = (tap: unknown, inbox = '', at = ts, plants = status) =>
  decideTap(typeof tap === 'string' ? tap : JSON.stringify(tap), plants, inbox, new Date(at), -480);

describe('plant page', () => {
  it('shows a card per plant with its name, last watered, due date and confidence, and the three buttons', () => {
    const page = renderPlants(status);
    expect(page).toContain(
      '<h3>Pothos</h3><p class="tags">Last watered 2026-12-08 · Due 2026-12-19 · Confidence rough</p>',
    );
    expect(page).toContain('<h3>Boston fern</h3><p class="tags">Last watered — · Due — · Confidence guess</p>');
    expect(page).toContain(
      '<button type="button" data-plant="pothos" data-type="water">Watered</button> ' +
        '<button type="button" data-plant="pothos" data-type="check" data-obs="wet">Still wet</button> ' +
        '<button type="button" data-plant="pothos" data-type="check" data-obs="dry">Dry</button>',
    );
    expect(page).toContain(
      '<button type="button" data-plant="house" data-type="photos">Photos sent</button> ' +
        '<button type="button" data-plant="jars" data-type="refresh">Jars refreshed</button>',
    );
  });

  it('renders every field from status.json as text', () => {
    const page = renderPlants(
      parseStatus(
        JSON.stringify({
          plants: {
            'x" onclick="alert(1)': {
              name: '<script>alert(1)</script>',
              last_water: '<b>today</b>',
              due: 7,
              confidence: '<img src=x onerror=alert(1)>',
            },
          },
        }),
      ),
    );
    expect(page).toContain('<h3>&#60;script&#62;alert(1)&#60;/script&#62;</h3>');
    expect(page).toContain(
      'Last watered &#60;b&#62;today&#60;/b&#62; · Due 7 · Confidence &#60;img src=x onerror=alert(1)&#62;',
    );
    expect(page).toContain('data-plant="x&#34; onclick=&#34;alert(1)"');
    expect(page).not.toMatch(/<script>alert|<img|<b>|onclick="/);
  });

  it('turns each offered tap into one line with only ts, plant, type, obs and src, stamped by the server', () => {
    const taps = [
      [
        { plant: 'pothos', type: 'water' },
        { plant: 'pothos', type: 'water', obs: null },
      ],
      [
        { plant: 'fern', type: 'check', obs: 'wet' },
        { plant: 'fern', type: 'check', obs: 'wet' },
      ],
      [
        { plant: 'fern', type: 'check', obs: 'bone_dry' },
        { plant: 'fern', type: 'check', obs: 'bone_dry' },
      ],
      [
        { plant: 'jars', type: 'refresh', obs: null },
        { plant: 'jars', type: 'refresh', obs: null },
      ],
      [
        { plant: 'house', type: 'photos' },
        { plant: 'house', type: 'photos', obs: null },
      ],
    ];
    for (const [body, written] of taps) {
      const decision = decide(body);
      expect(decision, JSON.stringify(body)).toEqual({
        line: `${JSON.stringify({ ts, ...written, src: 'page' })}\n`,
        reply: { ts, name: { pothos: 'Pothos', fern: 'Boston fern' }[written.plant] ?? written.plant },
      });
    }
  });

  it('refuses any tap outside the fixed set, or for a plant not in status.json', () => {
    const refused = [
      { plant: 'jade', type: 'water' }, // not in status.json
      { plant: 'jade', type: 'check', obs: 'wet' },
      { plant: ['pothos'], type: 'water' }, // page.py's fold would crash on a list
      { plant: 'pothos', type: 'fertilize' }, // status.json lists it; the server's set does not
      { plant: 'pothos', type: 'check', obs: 'soggy' },
      { plant: 'pothos', type: 'check' },
      { plant: 'pothos', type: 'water', obs: 'wet' },
      { plant: 'jars', type: 'water' }, // a chore is not a plant
      { plant: 'jars', type: 'photos' },
      { plant: 'jars', type: 'refresh', obs: 'wet' },
      { plant: 'pothos', type: 'refresh' },
      { plant: 'toString', type: 'water' },
      { plant: 'pothos', type: 'water', note: 'free text' },
      { plant: 'pothos', type: 'water', ts: '2020-01-01T00:00:00' },
      ['pothos', 'water'],
      null,
    ];
    for (const body of refused) {
      expect(decide(body), JSON.stringify(body)).toEqual({
        status: 400,
        error: 'not a tap this page offers',
      });
    }
    expect(decide('{"plant":')).toEqual({ status: 400, error: 'the body is not JSON' });
  });

  it('follows the tap table: each type for its own kind of plant, and feed never for a chore', () => {
    const checks = ['bone_dry', 'dry', 'slightly_dry', 'moist', 'wet'];
    const table: [type: string, obs: string | null, takenFor: string[]][] = [
      ['water', null, ['pothos']],
      ...checks.map((obs): [string, string, string[]] => ['check', obs, ['pothos']]),
      ['feed', null, ['pothos']],
      ['photos', null, ['house']],
      ['refresh', null, ['jars']],
      ['check', null, []],
      ['water', 'wet', []],
      ['feed', 'wet', []],
      ['photos', 'wet', []],
      ['refresh', 'wet', []],
      ['repot', null, []],
    ];
    for (const [type, obs, takenFor] of table) {
      for (const plant of ['pothos', 'house', 'jars', 'jade']) {
        const decision = decide({ plant, type, obs });
        expect('line' in decision, `${type} ${obs} ${plant}`).toBe(takenFor.includes(plant));
      }
    }
    const choresAsPlants = parseStatus(JSON.stringify({ plants: { house: {}, jars: {} } }));
    for (const plant of ['house', 'jars']) {
      expect(decide({ plant, type: 'feed' }, '', ts, choresAsPlants)).toMatchObject({ status: 400 });
      expect(decide({ plant, type: 'water' }, '', ts, choresAsPlants)).toHaveProperty('line');
    }
  });

  it("writes the README's example lines, one per tap", () => {
    const readme = fs.readFileSync(new URL('./README.md', import.meta.url), 'utf8');
    const lines = readme.split('\n').filter((line) => line.startsWith('{"ts":'));
    const types = lines.map((line, i) => {
      const { ts: at, src: _src, ...tap } = JSON.parse(line);
      const inbox = lines.slice(0, i).map((before) => `${before}\n`);
      expect(decide(tap, inbox.join(''), at), line).toHaveProperty('line', `${line}\n`);
      return tap.type;
    });
    expect(types).toEqual(['water', 'check', 'check', 'feed', 'refresh', 'photos', 'done', 'undo']);
  });

  it('takes the house buttons whatever status.json says about chores, as the fold does', () => {
    const noChores = parseStatus(JSON.stringify({ plants: {} }));
    expect(decide({ plant: 'house', type: 'photos' }, '', ts, noChores)).toHaveProperty('line');
  });

  it("starts its line on a new line when the inbox's last line has none", () => {
    const decision = decide({ plant: 'pothos', type: 'water' }, '{"ts":"x","src":"model"}');
    expect(decision).toHaveProperty(
      'line',
      `\n${JSON.stringify({ ts, plant: 'pothos', type: 'water', obs: null, src: 'page' })}\n`,
    );
  });

  it('passes over a page line whose ts is no time, or no text', () => {
    for (const at of ['soon', undefined, 5]) {
      const stray = `${JSON.stringify({ ts: at, plant: 'pothos', type: 'water', src: 'page' })}\n`;
      expect(decide({ plant: 'pothos', type: 'water' }, stray), String(at)).toMatchObject({ reply: { ts } });
    }
  });

  it("stops at the daily cap on today's page lines, and other writers' lines and other days don't count", () => {
    const line = (entry: object) => `${JSON.stringify(entry)}\n`;
    const page = (day: string) => line({ ts: `${day}T09:00:00-08:00`, plant: 'pothos', type: 'water', src: 'page' });
    const tap = { plant: 'pothos', type: 'water' };
    const others =
      line({ ts: `${today}T09:00:00-08:00`, plant: 'pothos', type: 'water', src: 'model' }).repeat(20) +
      page('2026-12-18').repeat(DAILY_TAP_CAP) +
      'not json\n';
    expect(decide(tap, others + page(today).repeat(DAILY_TAP_CAP - 1))).toHaveProperty('line');
    expect(decide(tap, others + page(today).repeat(DAILY_TAP_CAP))).toEqual({
      status: 429,
      error: `today already holds ${DAILY_TAP_CAP} page taps`,
    });
  });

  it('stamps the time at the given offset, with that offset, the same instant', () => {
    const now = new Date('2026-12-20T00:20:05Z');
    const stamps: [number, string][] = [
      [-480, '2026-12-19T16:20:05-08:00'],
      [0, '2026-12-20T00:20:05+00:00'],
      [330, '2026-12-20T05:50:05+05:30'],
    ];
    for (const [offset, stamp] of stamps) {
      expect(localIsoTime(now, offset)).toBe(stamp);
      expect(new Date(stamp).getTime()).toBe(now.getTime());
    }
  });
});

describe('done, undo and the recent taps', () => {
  const WATER = { plant: 'pothos', type: 'water' };
  const DONE = { plant: 'fern', type: 'done', item: 'fern-repot-2027' };
  const day = (time: string, date = '2026-12-19') => `${date}T${time}-08:00`;
  const line = (entry: object) => `${JSON.stringify(entry)}\n`;
  const undo = (of: string, plant = 'pothos') => ({ plant, type: 'undo', of });

  /** The inbox after each tap at its time; every one has to be taken. */
  function inboxOf(...taps: [at: string, tap: object][]): string {
    return taps.reduce((inbox, [at, tap]) => {
      const decision = decide(tap, inbox, at);
      if ('error' in decision) throw new Error(`${JSON.stringify(tap)}: ${decision.error}`);
      return inbox + decision.line;
    }, '');
  }

  it('writes a done with its item and an undo with its tap, and answers with the plant as status.json names it', () => {
    expect(decide(DONE)).toEqual({
      line: line({ ts, plant: 'fern', type: 'done', item: 'fern-repot-2027', src: 'page' }),
      reply: { ts, name: 'Boston fern' },
    });
    expect(decide(undo(day('16:00:00')), inboxOf([day('16:00:00'), WATER]))).toEqual({
      line: line({ ts, plant: 'pothos', type: 'undo', of: day('16:00:00'), src: 'page' }),
      reply: { ts, name: 'Pothos' },
    });
  });

  it('refuses a done for an unknown plant or a chore, or with an id that is not 1 to 64 of a-z, 0-9 and -', () => {
    expect(decide({ ...DONE, item: 'a'.repeat(64) })).toHaveProperty('line');
    const refused = [
      { ...DONE, plant: 'jade' },
      { ...DONE, plant: 'house' },
      { plant: 'fern', type: 'done' },
      ...['', 'a'.repeat(65), 'Fern', 'fern_repot', 'fern repot', 'fern\n', 7, null].map((item) => ({ ...DONE, item })),
      { ...DONE, obs: null },
      { ...WATER, item: 'fern-repot-2027' },
      { ...undo(day('16:00:00')), obs: null },
    ];
    for (const tap of refused) expect(decide(tap), JSON.stringify(tap)).toMatchObject({ status: 400 });
  });

  describe('undo', () => {
    const NONE = { status: 409, error: 'no such tap in the last 24 hours' };
    const at = day('16:00:00');

    it('is refused for an undo', () => {
      const inbox = inboxOf([at, WATER], [day('16:01:00'), undo(at)]);
      expect(decide(undo(day('16:01:00')), inbox)).toEqual(NONE);
    });

    it("is refused for another writer's line", () => {
      const model = { ts: at, plant: 'pothos', type: 'water', obs: null, src: 'model' };
      expect(decide(undo(at), line(model))).toEqual(NONE);
      expect(decide(undo(at), line({ ...model, src: 'page' }))).toHaveProperty('line');
    });

    it('is refused for a ts no tap has', () => {
      expect(decide(undo(day('16:00:01')), inboxOf([at, WATER]))).toEqual(NONE);
    });

    it('is refused for a tap on another plant', () => {
      expect(decide(undo(at, 'fern'), inboxOf([at, WATER]))).toEqual(NONE);
    });

    it('is refused for a tap already undone', () => {
      const inbox = inboxOf([at, WATER], [day('16:01:00'), undo(at)]);
      expect(decide(undo(at), inbox)).toEqual({ status: 409, error: 'it was already undone' });
    });

    it('is refused for a tap over 24 hours old', () => {
      const inbox = inboxOf([at, WATER]);
      expect(decide(undo(at), inbox, day('16:00:00', '2026-12-20'))).toHaveProperty('line');
      expect(decide(undo(at), inbox, day('16:00:01', '2026-12-20'))).toEqual(NONE);
    });
  });

  describe('the stamp', () => {
    const stampOf = (tap: object, inbox: string, at: string) => {
      const decision = decide(tap, inbox, at);
      return 'reply' in decision ? decision.reply.ts : decision;
    };

    it('is a second later than the last page line, whatever its plant, when the clock is not', () => {
      const first = inboxOf([ts, WATER]);
      expect(stampOf(DONE, first, ts)).toBe(day('16:20:06'));
      expect(stampOf(undo(ts), first, ts)).toBe(day('16:20:06'));
      const both = inboxOf([ts, WATER], [ts, DONE]);
      expect(stampOf({ plant: 'fern', type: 'feed' }, both, ts)).toBe(day('16:20:07'));
      expect(stampOf({ plant: 'fern', type: 'feed' }, both, day('16:21:00'))).toBe(day('16:21:00'));
    });

    it('is compared as a time, not as text', () => {
      // 16:20:05 in this zone, written in one where it is already the next day.
      const inbox = line({ ts: '2026-12-20T00:20:05+00:00', plant: 'fern', type: 'feed', obs: null, src: 'page' });
      expect(stampOf(WATER, inbox, day('16:21:00'))).toBe(day('16:21:00'));
    });

    it("refuses a tap when the last one is over a minute ahead of the server's clock, and says so", () => {
      const inbox = inboxOf([ts, WATER]);
      expect(stampOf(DONE, inbox, day('16:19:05'))).toBe(day('16:20:06'));
      expect(decide(DONE, inbox, day('16:19:04'))).toEqual({
        status: 409,
        error: `the last tap is stamped ${ts}, ahead of the server's clock`,
      });
    });
  });

  describe('a repeat', () => {
    const DRY = { plant: 'pothos', type: 'check', obs: 'dry' };
    const ALREADY = { status: 409, error: 'it was already recorded, 2026-12-19 16:20' };

    it('of the same tap is refused for 10 seconds, and other taps are not', () => {
      const inbox = inboxOf([ts, DRY]);
      // The first may have come at 16:20:05.9.
      expect(decide(DRY, inbox, day('16:20:15.800'))).toEqual(ALREADY);
      expect(decide(DRY, inbox, day('16:20:16'))).toHaveProperty('line');
      for (const other of [WATER, { ...DRY, obs: 'wet' }, { ...DRY, plant: 'fern' }]) {
        expect(decide(other, inbox), JSON.stringify(other)).toHaveProperty('line');
      }
      expect(decide({ ...WATER, type: 'feed' }, inboxOf([ts, WATER]))).toHaveProperty('line');
    });

    it('of a done is refused for 24 hours, and a done for another job is not', () => {
      const inbox = inboxOf([ts, DONE]);
      expect(decide(DONE, inbox, day('16:20:05', '2026-12-20'))).toEqual(ALREADY);
      expect(decide(DONE, inbox, day('16:20:06', '2026-12-20'))).toHaveProperty('line');
      expect(decide({ ...DONE, item: 'fern-prune-2027' }, inbox)).toHaveProperty('line');
    });

    it('is taken once the first was undone', () => {
      expect(decide(DONE, inboxOf([ts, DONE], [ts, undo(ts, 'fern')]))).toHaveProperty('line');
      expect(decide(DRY, inboxOf([ts, DRY], [ts, undo(ts)]))).toHaveProperty('line');
    });
  });

  it('leaves undo lines out of the daily cap, and takes an undo when the cap is reached', () => {
    const taps = (n: number) =>
      Array.from({ length: n }, (_, i): [string, object] => [
        day(`0${1 + Math.floor(i / 60)}:${String(i % 60).padStart(2, '0')}:00`),
        WATER,
      ]);
    const under = inboxOf(...taps(DAILY_TAP_CAP - 1), [day('02:00:00'), undo(day('01:00:00'))]);
    const full = under + inboxOf([day('02:01:00'), WATER]);
    expect(decide(DONE, under)).toHaveProperty('line');
    expect(decide(DONE, full)).toMatchObject({ status: 429 });
    expect(decide(undo(day('02:01:00')), full)).toHaveProperty('line');
  });

  it('lists the page taps of the last 24 hours with the name and the undo of each, and nothing else', () => {
    const inbox =
      inboxOf([day('16:20:04'), WATER]) +
      line({ ts: day('16:20:05'), plant: 'fern', type: 'water', obs: null, src: 'model', note: 'private' }) +
      'not json\n' +
      line({ ts: 'soon', plant: 'fern', type: 'water', src: 'page' }) +
      inboxOf(
        [day('16:20:05'), { plant: 'fern', type: 'check', obs: 'moist' }],
        [day('17:00:00'), DONE],
        [day('18:00:00'), { plant: 'jars', type: 'refresh' }],
        [day('19:00:00'), undo(day('17:00:00'), 'fern')],
      );
    const listed = JSON.parse(JSON.stringify(listTaps(inbox, status, new Date(day('16:20:05', '2026-12-20')))));
    expect(listed).toEqual([
      { ts: day('16:20:05'), plant: 'fern', name: 'Boston fern', type: 'check', obs: 'moist' },
      {
        ts: day('17:00:00'),
        plant: 'fern',
        name: 'Boston fern',
        type: 'done',
        item: 'fern-repot-2027',
        undone: day('19:00:00'),
      },
      { ts: day('18:00:00'), plant: 'jars', name: 'jars', type: 'refresh' },
    ]);
  });
});

describe('write guard', () => {
  const config = { host: 'board.example.ts.net:8444', login: 'owner@example.com' };
  const good = {
    origin: 'https://board.example.ts.net:8444',
    'tailscale-user-login': 'owner@example.com',
    'content-type': 'application/json',
    'content-length': '40',
  };

  it('lets through only the exact origin, the owner login and application/json', () => {
    expect(writeRefusal(good, config)).toBeNull();
    const refused: [Record<string, string | undefined>, number][] = [
      [{ origin: undefined }, 403],
      [{ origin: 'null' }, 403],
      [{ origin: 'http://board.example.ts.net:8444' }, 403],
      [{ origin: 'https://board.example.ts.net' }, 403],
      [{ origin: 'https://evil.example' }, 403],
      [{ 'tailscale-user-login': undefined }, 403],
      [{ 'tailscale-user-login': 'someone@example.com' }, 403],
      [{ 'content-type': 'application/json; charset=utf-8' }, 415],
      [{ 'content-type': 'text/plain' }, 415],
    ];
    for (const [change, status] of refused) {
      expect(writeRefusal({ ...good, ...change }, config), JSON.stringify(change)).toMatchObject({ status });
    }
  });
});
