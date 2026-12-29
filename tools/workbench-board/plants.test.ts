import fs from 'node:fs';

import { describe, expect, it } from 'vitest';

import { DAILY_TAP_CAP, decideTap, localIsoTime, parseStatus, renderPlants } from './plants.js';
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
      const decision = decideTap(JSON.stringify(body), status, '', ts);
      expect(decision, JSON.stringify(body)).toEqual({
        line: `${JSON.stringify({ ts, ...written, src: 'page' })}\n`,
        ts,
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
      expect(decideTap(JSON.stringify(body), status, '', ts), JSON.stringify(body)).toEqual({
        status: 400,
        error: 'not a tap this page offers',
      });
    }
    expect(decideTap('{"plant":', status, '', ts)).toEqual({ status: 400, error: 'the body is not JSON' });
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
        const decision = decideTap(JSON.stringify({ plant, type, obs }), status, '', ts);
        expect('line' in decision, `${type} ${obs} ${plant}`).toBe(takenFor.includes(plant));
      }
    }
    const choresAsPlants = parseStatus(JSON.stringify({ plants: { house: {}, jars: {} } }));
    for (const plant of ['house', 'jars']) {
      expect(decideTap(JSON.stringify({ plant, type: 'feed' }), choresAsPlants, '', ts)).toMatchObject({ status: 400 });
      expect(decideTap(JSON.stringify({ plant, type: 'water' }), choresAsPlants, '', ts)).toHaveProperty('line');
    }
  });

  it("writes the README's example lines, one per tap", () => {
    const readme = fs.readFileSync(new URL('./README.md', import.meta.url), 'utf8');
    const lines = readme.split('\n').filter((line) => line.startsWith('{"ts":'));
    const shapes = lines.map((line) => {
      const { ts: at, src: _src, ...tap } = JSON.parse(line);
      expect(decideTap(JSON.stringify(tap), status, '', at)).toEqual({ line: `${line}\n`, ts: at });
      return `${tap.type} ${tap.obs}`;
    });
    expect(shapes).toEqual(['water null', 'check wet', 'check dry', 'feed null', 'refresh null', 'photos null']);
  });

  it('takes the house buttons whatever status.json says about chores, as the fold does', () => {
    const noChores = parseStatus(JSON.stringify({ plants: {} }));
    expect(decideTap('{"plant":"house","type":"photos"}', noChores, '', ts)).toHaveProperty('line');
  });

  it("starts its line on a new line when the inbox's last line has none", () => {
    const decision = decideTap('{"plant":"pothos","type":"water"}', status, '{"ts":"x","src":"model"}', ts);
    expect(decision).toHaveProperty(
      'line',
      `\n${JSON.stringify({ ts, plant: 'pothos', type: 'water', obs: null, src: 'page' })}\n`,
    );
  });

  it("stops at the daily cap on today's page lines, and other writers' lines and other days don't count", () => {
    const line = (entry: object) => `${JSON.stringify(entry)}\n`;
    const page = (day: string) => line({ ts: `${day}T09:00:00-08:00`, plant: 'pothos', type: 'water', src: 'page' });
    const tap = '{"plant":"pothos","type":"water"}';
    const others =
      line({ ts: `${today}T09:00:00-08:00`, plant: 'pothos', type: 'water', src: 'model' }).repeat(20) +
      page('2026-12-18').repeat(DAILY_TAP_CAP) +
      'not json\n';
    expect(decideTap(tap, status, others + page(today).repeat(DAILY_TAP_CAP - 1), ts)).toHaveProperty('line');
    expect(decideTap(tap, status, others + page(today).repeat(DAILY_TAP_CAP), ts)).toEqual({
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
