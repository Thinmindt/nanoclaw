/**
 * `/running` and `/running/stop`: the list of what the host has running, the
 * confirm page for one entry of it, and the POST that asks the host to stop
 * it, through the real server with the clock set by the test.
 */
import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type Board, HOST, TAP, fixture, move, startBoard, ticked, tokenOf } from './harness.js';
import { MOVE_BODY_CAP, TOKEN_LIFE_MS, TOKEN_STORE } from './move.js';
import type { Entry } from './running.js';
import { SITE_CAP } from './workbench.js';

let root: string;
let exports: string;
let runningList: string;
let board: Board;

beforeEach(async () => {
  vi.stubEnv('TZ', 'America/Los_Angeles');
  const made = fixture();
  ({ root, exports } = made);
  runningList = path.join(root, 'running.json');
  board = await startBoard({ workbench: made.workbench, exports, runningList });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await board.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const RUN: Entry = {
  id: 'couplets-a40e',
  kind: 'playground run',
  seat: 'Architect',
  state: 'working',
  started_at: '2026-12-20T16:50:00.000Z',
  time_limit_s: 900,
  device: 'GPU',
};
const TALK: Entry = {
  id: 'sess-1-ab',
  kind: 'conversation',
  seat: 'Project Manager',
  state: 'working',
  conversation: 'all-agents discord:15:66',
};
const STOP_AT = '2026-12-20T17:04:00.000Z';

/** A time this many seconds before the board's clock. */
const ago = (seconds: number) => new Date(board.clock.now - seconds * 1000).toISOString();
/** Writes the host's list as it would stand now, each time a second old unless `times` says otherwise. */
const host = (running: Entry[], times: { written_at?: string; requests_read_at?: string } = {}) =>
  fs.writeFileSync(
    runningList,
    JSON.stringify({ written_at: ago(1), requests_read_at: ago(1), ...times, note: 'n', running }),
  );

const list = async () => (await board.send('GET', '/running')).body;
const cards = (page: string) => page.match(/<section class="card">.*?<\/section>/g) ?? [];
const confirm = (id: string, headers = {}) => board.send('GET', `/running/stop?id=${id}`, { host: HOST, ...headers });
const post = (body: string, headers: Record<string, string> = TAP) =>
  board.send('POST', '/running/stop', headers, body);
const error = () => JSON.parse(board.log.at(-1)!).error;

const requestFile = () => path.join(exports, 'board', 'stop-requests.jsonl');
const requests = () => (fs.existsSync(requestFile()) ? fs.readFileSync(requestFile(), 'utf8') : '');

describe('the list page', () => {
  it('shows each entry, and a stop link only for one that is working and has no stop time', async () => {
    host([
      RUN,
      TALK,
      { ...TALK, state: 'idle' },
      { ...RUN, stop_at: STOP_AT },
      { ...TALK, state: 'idle', stop_at: STOP_AT },
    ]);
    const page = await list();
    expect(page).toContain("<h1>What's running</h1><p>The list is from Dec 20, 08:59:59.</p>");
    const run =
      '<h2>Architect</h2><p class="id">playground run couplets-a40e</p>' +
      '<p>Started Dec 20, 08:50:00, limit 900 s, GPU</p>';
    const talk = '<h2>Project Manager</h2><p class="id">conversation all-agents discord:15:66</p>';
    const link = (id: string) => `<p><a class="stop" href="/running/stop?id=${id}">Stop</a></p>`;
    expect(cards(page)).toEqual(
      [
        `${run}<p>working</p>${link(RUN.id)}`,
        `${talk}<p>working</p>${link(TALK.id)}`,
        `${talk}<p>idle</p>`,
        `${run}<p>working, stops at Dec 20, 09:04:00</p>`,
        `${talk}<p>idle, stops at Dec 20, 09:04:00</p>`,
      ].map((card) => `<section class="card">${card}</section>`),
    );
  });

  it.each<[string, () => void]>([
    ['missing', () => {}],
    [
      'a link',
      () => {
        host([RUN]);
        fs.renameSync(runningList, `${runningList}.real`);
        fs.symlinkSync(`${runningList}.real`, runningList);
      },
    ],
    ['too big', () => fs.writeFileSync(runningList, ' '.repeat(SITE_CAP + 1))],
    ['cut short', () => fs.writeFileSync(runningList, '{"running":[')],
    ['not a list', () => fs.writeFileSync(runningList, 'null')],
  ])("says the host isn't answering, and logs why, when its file is %s", async (_name, given) => {
    given();
    const page = await list();
    expect(page).toContain("<p>The host isn't answering.</p>");
    expect(page).not.toMatch(/Nothing running|The list is from/);
    expect(cards(page)).toEqual([]);
    expect(error()).toContain(runningList);
  });

  const STOPPING = { ...TALK, stop_at: STOP_AT };
  it.each<[string, Entry[], () => Parameters<typeof host>[1], string, string, number]>([
    [
      'a list over 30 seconds old',
      [RUN, STOPPING],
      () => ({ written_at: ago(30.001) }),
      '08:59:29',
      "isn't answering",
      0,
    ],
    ['a list with no time', [RUN, STOPPING], () => ({ written_at: undefined }), '', "isn't answering", 0],
    ['a list from the future', [RUN, STOPPING], () => ({ written_at: ago(-1) }), '09:00:01', "isn't answering", 0],
    ['an old, empty list', [], () => ({ written_at: ago(31) }), '08:59:29', "isn't answering", 0],
    ['an empty list, no requests taken', [], () => ({ requests_read_at: undefined }), '08:59:59', 'Nothing running', 0],
    [
      'no look for requests',
      [RUN, STOPPING],
      () => ({ requests_read_at: undefined }),
      '08:59:59',
      "isn't taking stop requests",
      0,
    ],
    [
      'an old look',
      [RUN, STOPPING],
      () => ({ requests_read_at: ago(31) }),
      '08:59:59',
      "isn't taking stop requests",
      0,
    ],
    [
      'both 30 seconds old',
      [RUN, STOPPING],
      () => ({ written_at: ago(30), requests_read_at: ago(30) }),
      '08:59:30',
      '',
      1,
    ],
  ])('%s', async (_name, running, times, from, says, links) => {
    host(running, times());
    const page = await list();
    for (const words of ["isn't answering", 'Nothing running', "isn't taking stop requests"]) {
      expect(page.includes(words), words).toBe(words === says);
    }
    expect(/<p>The list is from (.*?)\.<\/p>/.exec(page)?.[1] ?? '').toBe(from && `Dec 20, ${from}`);
    expect(cards(page)).toHaveLength(running.length);
    expect(page.includes('stops at Dec 20, 09:04:00')).toBe(running.length > 0);
    expect(page.match(/class="stop"/g) ?? []).toHaveLength(links);
  });

  it('cleans and escapes the names, and shows the id of a conversation with none left', async () => {
    host([
      { ...TALK, seat: '<b>Se\u200Bat</b>', conversation: 'a\u202E<img src=x>' },
      { ...TALK, conversation: '' },
      { ...TALK, conversation: '\u2800 \u200B' },
      { ...RUN, id: 'a"&<b' },
    ]);
    const [markup, ...unnamed] = cards(await list());
    const id = unnamed.pop();
    expect(id).toContain('playground run a&#34;&#38;&#60;b</p>');
    expect(id).toContain('href="/running/stop?id=a%22%26%3Cb"');
    expect(markup).toContain('<h2>&#60;b&#62;Seat&#60;/b&#62;</h2><p class="id">conversation a&#60;img src=x&#62;</p>');
    for (const card of unnamed) expect(card).toContain('<p class="id">conversation sess-1-ab</p>');
  });
});

describe('the confirm page', () => {
  const NORMAL =
    "If it finishes on its own in those 5 minutes, or isn't working when the time comes, nothing is stopped. " +
    'That is a normal ending.';
  const SLOT = 'A new run can take the slot at once.';
  const AGAIN =
    'It stops whatever that conversation is working on then, and the seat starts again at once with a note.';

  it.each([
    [RUN, 'Architect', 'playground run couplets-a40e', SLOT, AGAIN],
    [TALK, 'Project Manager', 'conversation all-agents discord:15:66', AGAIN, SLOT],
  ])('names the entry and says what a stop does: $kind', async (entry, seat, name, says, not) => {
    host([entry]);
    const { status, body } = await confirm(entry.id);
    expect(status).toBe(200);
    expect(body).toContain(`<h2>${seat}</h2><p class="id">${name}</p>`);
    expect(body).toContain('It gets a 5-minute warning');
    expect(body).toContain(says);
    expect(body).not.toContain(not);
    expect(body).toContain("A stop can't be called off. A host restart before the time drops a conversation's stop.");
    expect(body).toContain(NORMAL);
    expect(body).not.toMatch(/fail/i);
    expect(body).toMatch(/<input class="tick" type="checkbox" [^>]*autocomplete="off"><label.*<button class="confirm"/);
  });

  it.each<[string, () => void, object, string]>([
    ['an old list', () => host([RUN], { written_at: ago(31) }), {}, 'The host isn&#39;t answering.'],
    [
      'an old look for requests',
      () => host([RUN], { requests_read_at: ago(31) }),
      {},
      'isn&#39;t taking stop requests',
    ],
    ['an entry that is gone', () => host([TALK]), {}, 'not on the host&#39;s list'],
    ['a stop time', () => host([{ ...RUN, stop_at: STOP_AT }]), {}, 'already being stopped, at Dec 20, 09:04:00'],
    ['an idle entry', () => host([{ ...RUN, state: 'idle' }]), {}, 'It is idle now'],
    ['a load that is not a page', () => host([RUN]), { 'sec-fetch-dest': 'image' }, 'Open this page from the board'],
  ])('gives the reason, no token and no button for %s', async (_name, given, headers, reason) => {
    given();
    const { status, body } = await confirm(RUN.id, headers);
    expect(status).toBe(400);
    expect(body).toContain(reason);
    expect(body).not.toMatch(/token|<button/);
  });

  it('logs why the list could not be read', async () => {
    expect((await confirm(RUN.id)).status).toBe(400);
    expect(error()).toContain(runningList);
  });

  it("carries the move page's headers, as the list and every answer do, and no page loads a script", async () => {
    const { headers } = await board.send('GET', '/move?item=alpha-1&to=Done');
    host([RUN]);
    const shown = await confirm(RUN.id);
    board.clock.now += 1000;
    const sent = await post(ticked(tokenOf(shown.body)));
    expect(sent.status).toBe(200);
    for (const reply of [await board.send('GET', '/running'), shown, sent, await confirm('gone'), await post('')]) {
      for (const name of ['content-security-policy', 'cross-origin-opener-policy', 'referrer-policy']) {
        expect(reply.headers[name], name).toBe(headers[name]);
      }
      expect(reply.body).not.toContain('<script');
    }
  });
});

describe('a confirmed stop', () => {
  it("adds the example's line after what is there, leaves the moves alone, and says what comes next", async () => {
    // The shape the host's reader is tested with too (src/cli/resources/running.test.ts).
    const example = fs.readFileSync('.claude/skills/add-playground/resources/stop-request.example.jsonl', 'utf8');
    const { time, id, seat } = JSON.parse(example);
    await move(board, 'alpha-1', 'In review');
    const moves = fs.readFileSync(path.join(exports, 'board', 'moves.jsonl'), 'utf8');
    const earlier = '{"id":"earlier"}\n';
    fs.writeFileSync(requestFile(), earlier);
    board.clock.now = Date.parse(time) - 1000;
    host([{ ...TALK, id, seat }]);
    const token = tokenOf((await confirm(id)).body);
    board.clock.now += 1000;
    const { status, body } = await post(ticked(token));
    expect(status).toBe(200);
    expect(requests()).toBe(earlier + example);
    expect(body).toContain('<h1>The host was asked at Dec 26, 17:30:00</h1>');
    expect(body).toContain('<a href="/running">');
    expect(body).toContain(
      "Still on the list with no stop time, 30 seconds to 5 minutes from now, means the host didn't take it.",
    );
    expect(body).toContain(
      "After the 5 minutes it was stopped, ended by itself, or wasn't working then. All three are normal. For " +
        "anything else, the host's stop log has the reason.",
    );
    expect(body).not.toMatch(/fail|http-equiv/i);

    const again = await post(ticked(token));
    expect(again.status).toBe(409);
    expect(again.body).toContain('The first tap: the host was asked at Dec 26, 17:30:00.');
    expect(requests()).toBe(earlier + example);
    expect(fs.readFileSync(path.join(exports, 'board', 'moves.jsonl'), 'utf8')).toBe(moves);
    expect(fs.readdirSync(path.join(exports, 'board')).sort()).toEqual([
      'confirmed',
      'moves.jsonl',
      'stop-requests.jsonl',
    ]);
  });

  it('is taken 10 minutes after the page was opened', async () => {
    host([RUN]);
    const token = tokenOf((await confirm(RUN.id)).body);
    board.clock.now += 10 * 60 * 1000;
    host([RUN]);
    expect((await post(ticked(token))).status).toBe(200);
  });
});

describe('a refused stop', () => {
  interface Case {
    status: number;
    /** What the log line and the page say. */
    log: string;
    page: string;
    spent: boolean;
    body?: (token: string) => string;
    headers?: Record<string, string>;
    /** What happens between opening the page and the tap. */
    given?: () => unknown;
    /** How long after the page the tap comes. */
    wait?: number;
  }
  const without = (name: string) => Object.fromEntries(Object.entries(TAP).filter(([key]) => key !== name));
  const request = { status: 403, spent: false };
  const listed = { status: 409, spent: true };
  const cases: Record<string, Case> = {
    'a body over the cap': {
      status: 413,
      spent: false,
      body: (token) => ticked(token) + 'x'.repeat(MOVE_BODY_CAP),
      log: 'body too large',
      page: 'carried too much',
    },
    'no Sec-Fetch-Site': {
      ...request,
      headers: without('sec-fetch-site'),
      log: 'no Sec-Fetch-Site',
      page: 'did not say where it came from',
    },
    'another site': {
      ...request,
      headers: { ...TAP, 'sec-fetch-site': 'cross-site' },
      log: 'cross-site',
      page: 'from another site',
    },
    'no tap': { ...request, headers: without('sec-fetch-user'), log: 'not a user tap', page: 'was not a tap' },
    'the wrong origin': {
      ...request,
      headers: { ...TAP, origin: 'null' },
      log: 'wrong origin',
      page: 'from another page',
    },
    'the wrong login, before any look at the token': {
      ...request,
      body: () => ticked('not-a-token'),
      headers: { ...TAP, 'tailscale-user-login': 'someone@example.com' },
      log: "not the owner's login",
      page: 'not the owner&#39;s login',
    },
    'an unknown token': {
      status: 400,
      spent: false,
      body: () => ticked('not-a-token'),
      log: 'unknown token',
      page: 'does not know this confirm',
    },
    'a token past its life': {
      status: 400,
      spent: true,
      wait: TOKEN_LIFE_MS + 1,
      log: 'token expired',
      page: 'open for more than 10 minutes',
    },
    'a tap too soon, before any look at the box': {
      status: 425,
      spent: true,
      wait: 999,
      body: (token) => `token=${token}`,
      log: 'too soon after the page',
      page: 'came too soon',
    },
    'a box not ticked, before any look at the list': {
      status: 400,
      spent: true,
      body: (token) => `token=${token}`,
      given: () => fs.rmSync(runningList),
      log: 'not ticked',
      page: 'was not ticked',
    },
    'a list that went stale': {
      status: 503,
      spent: true,
      given: () => host([], { written_at: ago(31) }),
      log: 'host not answering',
      page: 'The host isn&#39;t answering.',
    },
    'a list that cannot be read': {
      status: 503,
      spent: true,
      given: () => fs.rmSync(runningList),
      log: 'running.json: ',
      page: 'The host isn&#39;t answering.',
    },
    'a host that stopped taking requests': {
      status: 503,
      spent: true,
      given: () => host([], { requests_read_at: ago(31) }),
      log: 'host not taking requests',
      page: 'isn&#39;t taking stop requests',
    },
    'an entry that is gone': { ...listed, given: () => host([TALK]), log: 'not on the list', page: 'probably ended' },
    'an entry already being stopped, though idle': {
      ...listed,
      given: () => host([{ ...RUN, state: 'idle', stop_at: STOP_AT }]),
      log: 'already being stopped',
      page: 'already being stopped, at Dec 20, 09:04:00',
    },
    'an entry now idle, and changed': {
      ...listed,
      given: () => host([{ ...RUN, state: 'idle', seat: 'Scout' }]),
      log: 'idle',
      page: 'It is idle now',
    },
    ...Object.fromEntries(
      Object.entries({ kind: 'conversation', seat: 'Scout', started_at: STOP_AT, conversation: 'room' }).map(
        ([key, value]): [string, Case] => [
          `an entry with another ${key}`,
          {
            ...listed,
            given: () => host([{ ...RUN, [key]: value }]),
            log: 'entry changed',
            page: 'changed since the page was shown',
          },
        ],
      ),
    ),
    'a request that cannot be written': {
      status: 500,
      spent: true,
      given: () => fs.writeFileSync(path.join(exports, 'board'), ''),
      log: "refusing 'board'",
      page: 'could not write the request',
    },
    'a missing exports folder': {
      status: 500,
      spent: true,
      given: () => fs.rmdirSync(exports),
      log: 'no exports folder',
      page: 'could not write the request',
    },
  };

  it.each(Object.entries(cases))('%s: its own reason, nothing asked', async (_name, c) => {
    host([RUN]);
    const token = tokenOf((await confirm(RUN.id)).body);
    board.clock.now += c.wait ?? 1000;
    host([RUN]);
    c.given?.();
    const reply = await post((c.body ?? ticked)(token), c.headers);
    expect(reply.status).toBe(c.status);
    expect(reply.body).toContain('<h1>The host was not asked</h1>');
    expect(reply.body).toContain(c.page);
    expect(error()).toContain(c.log);
    expect(requests()).toBe('');

    // The same page's token again, with nothing wrong: spent, and the page says what the first tap did, or still good.
    fs.rmSync(exports, { recursive: true, force: true });
    fs.mkdirSync(exports);
    board.clock.now += 1000;
    host([RUN]);
    const again = await post(ticked(token));
    expect(again.status).toBe(c.spent ? 409 : 200);
    if (c.spent) {
      expect(again.body).toContain('This confirm was already used');
      expect(again.body).toContain('The first tap: the host was not asked.');
      expect(again.body).toContain(c.page);
      expect(requests()).toBe('');
    }
  });

  it("a move's token is unknown here, and a page of one drops none of the other's", async () => {
    host([RUN]);
    const moveToken = tokenOf((await board.send('GET', '/move?item=alpha-1&to=Done')).body);
    const stopToken = tokenOf((await confirm(RUN.id)).body);
    for (let i = 0; i < TOKEN_STORE; i++) await board.send('GET', '/move?item=alpha-1&to=Gap');
    board.clock.now += 1000;
    await post(ticked(moveToken));
    expect(error()).toBe('unknown token');
    expect((await post(ticked(stopToken))).status).toBe(200);
  });
});
