/**
 * `/note`: the page with the box the host renders for one ticket, and the POST
 * that records what was typed, through the real server with the clock set by the test.
 */
import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  type Board,
  HOST,
  PARTICLE_LIFE_HOST,
  type Reply,
  TAP,
  fixture,
  item,
  move,
  startBoard,
  tokenOf,
  write,
} from './harness.js';
import { TOKEN_STORE } from './move.js';
import { DAILY_NOTE_CAP, NOTE_BODY_CAP, NOTE_CAP, NOTE_LIFE_MS } from './note.js';
import { localIsoTime } from './plants.js';

let root: string;
let workbench: string;
let exports: string;
let itemFile: string;
let board: Board;

beforeEach(async () => {
  ({ root, workbench, exports } = fixture());
  itemFile = path.join(workbench, 'projects', 'alpha', 'items', 'alpha-1.md');
  board = await startBoard({ workbench, exports });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await board.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const notesFile = () => path.join(exports, 'board', 'notes.jsonl');
const notes = () => (fs.existsSync(notesFile()) ? fs.readFileSync(notesFile(), 'utf8') : '');
/** The file's last line, which must end it and parse. */
const lastNote = () => JSON.parse(/([^\n]*)\n$/.exec(notes())![1]);

const open = (id = 'alpha-1') => board.send('GET', `/note?on=${id}`);
const freshToken = async () => tokenOf((await open()).body);
const post = (fields: Record<string, string>, headers: Record<string, string> = TAP) =>
  board.send('POST', '/note', headers, new URLSearchParams({ on: 'alpha-1', ...fields }).toString());
const send = async (text: string) => post({ token: await freshToken(), text });

const FRESH = '<a href="/note?on=alpha-1">';
/** A note no page or log line holds by chance. */
const TYPED = 'why <b>this</b> one?';
const TYPED_SHOWN = 'why &#60;b&#62;this&#60;/b&#62; one?';

describe('the note page', () => {
  it('shows the ticket, its title as plain text, a box and Send, with no script, and ignores text in the address', async () => {
    fs.writeFileSync(itemFile, item('Gap', '<b>Bold</b> t\u200Bitle'));
    const reply = await board.send('GET', '/note?on=alpha-1&text=from-the-address&title=Forged');
    expect(reply.status).toBe(200);
    expect(reply.body).toContain('<p class="id">alpha-1</p><h1>&#60;b&#62;Bold&#60;/b&#62; title</h1>');
    expect(reply.body).toMatch(/<textarea id="text" name="text" [^>]*><\/textarea><button type="submit">Send</);
    expect(reply.body).not.toMatch(/<script|from-the-address|Forged/);
  });

  it("carries the confirm page's headers on every answer", async () => {
    const { headers } = await board.send('GET', '/move?item=alpha-1&to=Done');
    for (const reply of [await open(), await open('nope'), await send('hello'), await post({ token: 'unknown' })]) {
      for (const name of ['content-security-policy', 'cross-origin-opener-policy', 'referrer-policy']) {
        expect(reply.headers[name], name).toBe(headers[name]);
      }
    }
  });

  it('gives a problem page and no token for an id that is bad, unknown, on two files or unreadable, or a load that is not a page', async () => {
    write(path.join(workbench, 'projects', 'beta', 'items', 'beta-1.md'), '# No frontmatter\n');
    write(path.join(workbench, 'projects', 'beta', 'items', 'beta-2.md'), item('Gap', 'One'));
    write(path.join(workbench, 'projects', 'gamma', 'items', 'beta-2.md'), item('Gap', 'Two'));
    const cases: [string, Record<string, string>, string][] = [
      ['..%2Falpha-1', {}, 'not a ticket id'],
      ['alpha-9', {}, 'No ticket alpha-9'],
      ['beta-1', {}, 'no frontmatter'],
      ['beta-2', {}, 'more than one project'],
      ['alpha-1', { 'sec-fetch-dest': 'image' }, 'Open this page from the board'],
    ];
    for (const [id, headers, problem] of cases) {
      const reply = await board.send('GET', `/note?on=${id}`, { host: HOST, ...headers });
      expect(reply.status, id).toBe(400);
      expect(reply.body, id).toContain(problem);
      expect(reply.body, id).not.toContain('<form');
    }
  });
});

describe('a recorded note', () => {
  it('adds one line, leaves the moves alone, and shows the text back with a link to the ticket', async () => {
    await move(board, 'alpha-1', 'In review');
    const moves = path.join(exports, 'board', 'moves.jsonl');
    const before = fs.readFileSync(moves, 'utf8');
    const reply = await send(TYPED);
    expect(reply.status).toBe(200);
    expect(reply.body).toContain('<h1>Note #1</h1>');
    expect(reply.body).toContain(`<p class="text">${TYPED_SHOWN}</p>`);
    expect(reply.body).toContain('<a href="/site/items/alpha-1.html">');
    const date = new Date(board.clock.now);
    const time = localIsoTime(date, -date.getTimezoneOffset());
    expect(notes()).toBe(
      `${JSON.stringify({ n: 1, time, item: 'alpha-1', login: 'owner@example.com', text: TYPED })}\n`,
    );
    expect(fs.readFileSync(moves, 'utf8')).toBe(before);
    expect(fs.readdirSync(path.join(exports, 'board')).sort()).toEqual(['confirmed', 'moves.jsonl', 'notes.jsonl']);
  });

  it('keeps line breaks, tabs, accents and joined emoji, and drops what the owner could not see', async () => {
    const cases = {
      'one\r\ntwo\r\n\r\nthree\tfour': 'one\ntwo\n\nthree\tfour',
      'Caf\u00E9 cre\u0300me \u2699\uFE0F \u{1F469}\u200D\u{1F4BB}':
        'Caf\u00E9 cre\u0300me \u2699\uFE0F \u{1F469}\u200D\u{1F4BB}',
      'a\u200Bb\uFEFFc\u00ADd\u3164e\u2800f\u202Eg\u0007h\u{E0041}i': 'abcdefghi',
      'now\u00A0here\u2028there': 'now here there',
      'a "quote"\r\n{"n":99}': 'a "quote"\n{"n":99}',
    };
    for (const [typed, kept] of Object.entries(cases)) {
      const lines = notes().split('\n').length;
      expect((await send(typed)).status, typed).toBe(200);
      expect(lastNote().text, typed).toBe(kept);
      expect(notes().split('\n').length, typed).toBe(lines + 1);
    }
  });

  it('is counted in characters once it is cleaned, up to the cap', async () => {
    // Each pair is a character fewer once cleaned; every emoji is one character and two UTF-16 units.
    const typed = '\r\n'.repeat(500) + '\u200B' + '\u{1F600}'.repeat(NOTE_CAP - 500);
    expect((await send(typed)).status).toBe(200);
    expect((await send(`${typed}x`)).body).toContain(`has ${NOTE_CAP + 1} characters`);
    // The longest encoding a note at the cap can have still fits the body.
    expect((await send('\u{1F600}'.repeat(NOTE_CAP))).status).toBe(200);
  });

  it('goes on its own line, numbered past every line and number, after a bad line and one cut short', async () => {
    const line = (n: number) => JSON.stringify({ n, time: '2026-01-01T00:00:00-08:00', text: 'old' });
    const cases: [string, number][] = [
      [`${line(1)}\nnot json\n`, 3],
      [`${line(41)}\n{"n":42,"text":"cut sh`, 42],
      ['null\n"text"\n{"n":"9"}\n', 4],
    ];
    for (const [before, n] of cases) {
      write(notesFile(), before);
      expect((await send(TYPED)).status).toBe(200);
      expect(notes().startsWith(before.endsWith('\n') ? before : `${before}\n`)).toBe(true);
      expect(lastNote()).toMatchObject({ n, text: TYPED });
      expect((await move(board, 'alpha-1', n % 2 ? 'Done' : 'Gap')).status).toBe(200);
    }
    expect(board.log.join('\n')).not.toMatch(/cut sh|not json/);
  });

  it('is taken 30 minutes after the page was opened, though the ticket changed since', async () => {
    const token = await freshToken();
    board.clock.now += 30 * 60 * 1000;
    fs.writeFileSync(itemFile, 'rewritten, with no frontmatter');
    expect((await post({ token, text: TYPED })).status).toBe(200);
  });
});

/** Fills the day's notes up to `count`, after one from the day before. */
function notesToday(count: number): void {
  const at = (ms: number) => localIsoTime(new Date(ms), -new Date(ms).getTimezoneOffset());
  const line = (n: number, time: string) => `${JSON.stringify({ n, time, item: 'alpha-1', text: 'old' })}\n`;
  let text = line(1, at(board.clock.now - 86_400_000));
  for (let n = 2; n <= count + 1; n++) text += line(n, at(board.clock.now));
  write(notesFile(), text);
}

describe('a refused note', () => {
  const without = (name: string) => Object.fromEntries(Object.entries(TAP).filter(([key]) => key !== name));
  const twin = () => path.join(workbench, 'projects', 'beta', 'items', 'alpha-1.md');
  const hideWorkbench = () => fs.rmSync(path.join(workbench, 'projects'), { recursive: true });
  const refuseAppend = () => {
    const real = fs.writeFileSync;
    vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
      if (!String(data).startsWith('{"n"')) return real(file, data, options);
      fs.writeSync(file as number, String(data).slice(0, 60));
      throw new Error('disk full');
    });
  };

  interface Case {
    /** What the log line and the page say. */
    log: string;
    page: string;
    status: number;
    text?: string;
    fields?: Record<string, string>;
    headers?: Record<string, string>;
    /** What happens between opening the page and the tap. */
    given?: () => unknown;
    /** Whether the page shows the text back, links a new note page, and has spent the token. */
    back: boolean;
    fresh: boolean;
    spent: boolean;
  }
  const request = { status: 403, back: false, fresh: false, spent: false };
  const after = { back: true, spent: true };
  const cases: Record<string, Case> = {
    'a body over the cap': {
      ...request,
      status: 413,
      text: TYPED + 'x'.repeat(NOTE_BODY_CAP),
      log: 'body too large',
      page: 'Press Back to copy your text',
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
    "Particle Life's origin, before any look at the token": {
      ...request,
      fields: { token: '' },
      headers: { ...TAP, origin: `https://${PARTICLE_LIFE_HOST}` },
      log: 'wrong origin',
      page: 'from another page',
    },
    'the wrong login': {
      ...request,
      headers: { ...TAP, 'tailscale-user-login': 'someone@example.com' },
      log: "not the owner's login",
      page: 'not the owner&#39;s login',
    },
    'no token': {
      status: 400,
      fields: { token: '' },
      log: 'unknown token',
      page: 'does not know this page',
      back: true,
      fresh: true,
      spent: false,
    },
    'an unknown token': {
      status: 400,
      fields: { token: 'not-a-token' },
      log: 'unknown token',
      page: 'does not know this page',
      back: true,
      fresh: true,
      spent: false,
    },
    'a token past its life': {
      ...after,
      status: 400,
      given: () => (board.clock.now += NOTE_LIFE_MS + 1),
      log: 'token expired',
      page: 'open for more than 30 minutes',
      fresh: true,
    },
    'a ticket that is gone': {
      ...after,
      status: 409,
      given: () => fs.rmSync(itemFile),
      log: 'No ticket alpha-1 is on the workbench.',
      page: 'No ticket alpha-1',
      fresh: false,
    },
    'a ticket on two files': {
      ...after,
      status: 409,
      given: () => write(twin(), item('Gap', 'Twin')),
      log: 'alpha-1 is in more than one project.',
      page: 'more than one project',
      fresh: false,
    },
    'a ticket that cannot be read': {
      ...after,
      status: 409,
      given: () => {
        fs.rmSync(itemFile);
        fs.symlinkSync(path.join(root, 'elsewhere.md'), itemFile);
      },
      log: "alpha-1 can't be read: it is a link.",
      page: 'be read: it is a link',
      fresh: false,
    },
    'a workbench that cannot be read': {
      ...after,
      status: 500,
      given: hideWorkbench,
      log: 'no projects folder in the workbench',
      page: 'could not read the workbench',
      fresh: false,
    },
    'an empty note, invisible characters only': {
      ...after,
      status: 400,
      text: ' \r\n\t\u200B\u200D\uFE0F',
      log: 'empty note',
      page: 'was empty',
      fresh: true,
    },
    'a note over the cap': {
      ...after,
      status: 400,
      text: TYPED + 'x'.repeat(NOTE_CAP),
      log: 'note too long',
      page: `has ${NOTE_CAP + TYPED.length} characters`,
      fresh: true,
    },
    "a note past the day's cap": {
      ...after,
      status: 429,
      given: () => notesToday(DAILY_NOTE_CAP),
      log: 'daily cap',
      page: 'Try again tomorrow',
      fresh: false,
    },
    'a line that cannot be written': {
      ...after,
      status: 500,
      given: refuseAppend,
      log: 'disk full',
      page: 'could not write it',
      fresh: true,
    },
  };

  it.each(Object.entries(cases))('%s: its own reason, nothing recorded, no text in the log', async (_name, c) => {
    const token = await freshToken();
    c.given?.();
    const before = notes();
    const text = c.text ?? TYPED;
    const reply = await post({ token, text, ...c.fields }, c.headers);
    expect(reply.status).toBe(c.status);
    expect(reply.body).toContain('<h1>The note was not recorded</h1>');
    expect(reply.body).toContain(c.page);
    expect(notes()).toBe(before);
    expect(JSON.parse(board.log.at(-1)!).error).toContain(c.log);
    expect(reply.body.includes('You typed:')).toBe(c.back);
    if (c.back && text.includes(TYPED)) expect(reply.body).toContain(TYPED_SHOWN);
    expect(reply.body.includes(FRESH)).toBe(c.fresh);
    expect(reply.body).toContain('<a href="/">Back to the board</a>');

    // The same page's token again, with nothing wrong: spent, and the page says what the first tap did, or still good.
    vi.restoreAllMocks();
    const again = await post({ token, text: TYPED });
    if (c.spent) {
      expect(again.status).toBe(409);
      expect(again.body).toContain('This page was already used');
      expect(again.body).toContain('The first tap: the note was not recorded.');
      expect(again.body).toContain(c.page);
      expect(again.body).toContain(TYPED_SHOWN);
      expect(notes()).toBe(before);
    } else {
      expect(again.status).toBe(200);
    }
    expect(board.log.join('\n')).not.toContain('why');
  });

  it('a double tap records once, and the second page says so with the number', async () => {
    const token = await freshToken();
    expect((await post({ token, text: TYPED })).status).toBe(200);
    const again = await post({ token, text: TYPED });
    expect(again.status).toBe(409);
    expect(again.body).toContain('The first tap: recorded, as note #1.');
    expect(again.body).toContain(TYPED_SHOWN);
    expect(lastNote().n).toBe(1);
  });

  it("a move's token is unknown here, and a note's token on /move; a page of one drops none of the other's", async () => {
    const moveToken = tokenOf((await board.send('GET', '/move?item=alpha-1&to=Done')).body);
    const noteToken = await freshToken();
    for (let i = 0; i < TOKEN_STORE; i++) await board.send('GET', '/move?item=alpha-1&to=Gap');
    board.clock.now += 1000;
    const onNote = await post({ token: moveToken, text: TYPED });
    expect(onNote.body).toContain('does not know this page');
    expect(JSON.parse(board.log.at(-1)!).error).toBe('unknown token');
    await board.send('POST', '/move', TAP, `token=${noteToken}&tick=on`);
    expect(JSON.parse(board.log.at(-1)!).error).toBe('unknown token');
    expect((await post({ token: noteToken, text: TYPED })).status).toBe(200);
  });

  it('checks the login before the token, and the ticket before the text, when two are wrong', async () => {
    const reply: Reply = await post({ token: 'not-a-token', text: TYPED }, { ...TAP, 'tailscale-user-login': 'x' });
    expect(JSON.parse(board.log.at(-1)!).error).toBe("not the owner's login");
    expect(reply.body).not.toContain(TYPED_SHOWN);
    const token = await freshToken();
    fs.rmSync(itemFile);
    await post({ token, text: '' });
    expect(JSON.parse(board.log.at(-1)!).error).toBe('No ticket alpha-1 is on the workbench.');
  });

  it('a link to a new page is made from a ticket id only', async () => {
    const reply = await post({ token: 'not-a-token', text: TYPED, on: 'x"><script>' });
    expect(reply.body).toContain('does not know this page');
    expect(reply.body).not.toMatch(/<script|Open a new note page/);
  });

  it("takes the day's last note, refuses one more, and takes notes again the next day", async () => {
    notesToday(DAILY_NOTE_CAP - 1);
    expect((await send(TYPED)).status).toBe(200);
    expect((await send(TYPED)).status).toBe(429);
    board.clock.now += 86_400_000;
    expect((await send(TYPED)).status).toBe(200);
  });
});
