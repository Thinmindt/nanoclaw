/**
 * `/move`: the confirm page the host renders from the item file, and the POST
 * that records the move, through the real server with the clock set by the test.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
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
  ticked,
  tokenOf,
  write,
} from './harness.js';
import { DAILY_MOVE_CAP, TITLE_CAP, TOKEN_LIFE_MS, TOKEN_STORE } from './move.js';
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

const movesFile = () => path.join(exports, 'board', 'moves.jsonl');
const lines = () =>
  fs.existsSync(movesFile())
    ? fs
        .readFileSync(movesFile(), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
const confirmedDir = () => path.join(exports, 'board', 'confirmed');

/** Everything the server records, byte for byte. */
function recorded(): string {
  const board = path.join(exports, 'board');
  if (!fs.existsSync(board)) return 'nothing';
  return fs
    .readdirSync(board, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const file = path.join(entry.parentPath, entry.name);
      return `${file}\n${fs.readFileSync(file, 'base64')}`;
    })
    .sort()
    .join('\n');
}

const confirm = (id = 'alpha-1', to = 'In review') =>
  board.send('GET', `/move?item=${id}&to=${encodeURIComponent(to)}`);
const post = (token: string, headers: Record<string, string> = TAP, extra = '') =>
  board.send('POST', '/move', headers, `${ticked(token)}${extra}`);

/** A refusal: not 2xx, a page saying so, nothing recorded changed, and the reason in the log line. */
async function expectRefused(send: () => Promise<Reply>, reason: string): Promise<Reply> {
  const before = recorded();
  const reply = await send();
  expect(reply.status).toBeGreaterThanOrEqual(400);
  expect(reply.body).toContain(reason === 'token already used' ? 'already used' : 'The move was not recorded');
  expect(recorded()).toBe(before);
  expect(JSON.parse(board.log.at(-1)!).error).toBe(reason);
  return reply;
}

describe('the confirm page', () => {
  it('shows the target, the current state, the id and the title, in that order, all read from the item file', async () => {
    const reply = await board.send('GET', '/move?item=alpha-1&to=Done&from=Gap&title=Forged');
    expect(reply.status).toBe(200);
    const order = [
      'Move to <strong>Done</strong>',
      'Now In progress',
      '<p class="id">alpha-1</p>',
      '<h1>Inside item</h1>',
    ];
    const at = order.map((text) => reply.body.indexOf(text));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(reply.body).not.toMatch(/Forged|Gap/);
  });

  it('says a move to Agreed or ToDo is an approval, and no other', async () => {
    for (const to of ['Agreed', 'ToDo'])
      expect((await confirm('alpha-1', to)).body, to).toContain('This move is an approval.');
    for (const to of ['Gap', 'Proposed', 'Refining', 'In review', 'Done', 'Shelved']) {
      expect((await confirm('alpha-1', to)).body, to).not.toContain('approval');
    }
  });

  it('escapes the title, strips characters that show nothing, and cuts it', async () => {
    const titles = {
      '<script>alert(1)</script>': '&#60;script&#62;alert(1)&#60;/script&#62;',
      '<img src=x onerror=alert(1)>': '&#60;img src=x onerror=alert(1)&#62;',
      'safe\u202Eexe.txt\u0007': 'safeexe.txt',
      'a\u200Bb\uFEFFc\u00ADd\u3164e\u2800f': 'abcdef',
      'now\u00A0here\tand\u2028there': 'now here and there',
      'Caf\u00E9 cre\u0300me, 2 \u00D7 \u20AC5': 'Caf\u00E9 cre\u0300me, 2 \u00D7 \u20AC5',
      'Move the gateway \u2699': 'Move the gateway \u2699',
      ['x'.repeat(TITLE_CAP + 5)]: 'x'.repeat(TITLE_CAP),
    };
    for (const [title, shown] of Object.entries(titles)) {
      fs.writeFileSync(itemFile, item('Gap', title));
      expect((await confirm()).body, title).toContain(`<h1>${shown}</h1>`);
    }
  });

  it('says what is wrong, with no button, for a bad id or state, a missing or doubled item, or one it cannot read', async () => {
    write(path.join(workbench, 'projects', 'beta', 'items', 'alpha-1.md'), item('Gap', 'Twin'));
    write(path.join(workbench, 'projects', 'beta', 'items', 'beta-1.md'), '# No frontmatter\n');
    write(path.join(workbench, 'projects', 'beta', 'items', 'beta-2.md'), item('Someday', 'Odd state'));
    write(path.join(root, 'outside.md'), item('Gap', 'Outside'));
    fs.symlinkSync(path.join(root, 'outside.md'), path.join(workbench, 'projects', 'beta', 'items', 'beta-3.md'));
    write(path.join(workbench, 'projects', 'beta', 'items', 'beta-4.md'), item('Gap', 'Fine'));
    write(path.join(workbench, 'projects', 'beta', 'items', 'beta-5.md'), item('Gap', '\u200B \u2800'));
    // Entries the lookup passes over: a file, a linked project, a linked items folder, a project with no items yet.
    write(path.join(workbench, 'projects', 'README.md'), 'a file among the projects');
    fs.symlinkSync(path.join(workbench, 'projects', 'beta'), path.join(workbench, 'projects', 'linked'));
    fs.mkdirSync(path.join(workbench, 'projects', 'gamma'));
    fs.symlinkSync(
      path.join(workbench, 'projects', 'beta', 'items'),
      path.join(workbench, 'projects', 'gamma', 'items'),
    );
    fs.mkdirSync(path.join(workbench, 'projects', 'empty'));
    const cases = {
      '/move?item=Alpha-1&to=Done': 'not an item id',
      '/move?item=..%2Falpha-1&to=Done': 'not an item id',
      '/move?item=gamma-9&to=Done': 'No item gamma-9',
      '/move?item=alpha-1&to=Done': 'more than one project',
      '/move?item=beta-1&to=Done': 'no frontmatter',
      '/move?item=beta-2&to=Done': 'not one of the workbench states',
      '/move?item=beta-3&to=Done': 'a link',
      '/move?item=beta-4&to=Someday': 'not a state',
      '/move?item=beta-4&to=Gap': 'already Gap',
      '/move?item=beta-5&to=Done': 'beta-5 has no readable title',
    };
    for (const [rawPath, problem] of Object.entries(cases)) {
      const reply = await board.send('GET', rawPath);
      expect(reply.status, rawPath).toBe(400);
      expect(reply.body, rawPath).toContain(problem);
      expect(reply.body, rawPath).not.toContain('<form');
    }
    // Control: a readable item, one target away, found once though two links lead to its folder.
    expect((await confirm('beta-4', 'Done')).body).toContain('<form');
  });

  it('names the error when an item file cannot be read, and answers 500 when its folder cannot be opened', async () => {
    const real = fs.openSync;
    const deny = (end: string) =>
      vi.spyOn(fs, 'openSync').mockImplementation((...args: Parameters<typeof fs.openSync>) => {
        if (String(args[0]).endsWith(end)) {
          throw Object.assign(new Error(`EACCES: permission denied, open '${end}'`), { code: 'EACCES' });
        }
        return real(...args);
      });
    deny('/alpha-1.md');
    const file = await confirm();
    expect(file.status).toBe(400);
    expect(file.body).toContain('permission denied');
    expect(file.body).not.toContain('<form');
    vi.restoreAllMocks();
    deny('/items');
    const folder = await confirm();
    expect(folder.status).toBe(500);
    expect(folder.body).not.toContain('<form');
    expect(JSON.parse(board.log.at(-1)!).error).toContain('EACCES');
  });

  it('logs the read error, not an edit, when the item file cannot be read at the tap', async () => {
    const token = tokenOf((await confirm()).body);
    const real = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      if (String(args[0]).endsWith('/alpha-1.md')) {
        throw Object.assign(new Error("EACCES: permission denied, open '/alpha-1.md'"), { code: 'EACCES' });
      }
      return real(...args);
    });
    board.clock.now += 1000;
    await expectRefused(() => post(token), "EACCES: permission denied, open '/alpha-1.md'");
  });

  it('refuses an item file over the size cap, and reads one at the cap', async () => {
    const cap = 256 * 1024;
    const big = item('Gap', 'Big') + 'x'.repeat(cap);
    fs.writeFileSync(itemFile, big);
    const over = await confirm();
    expect(over.status).toBe(400);
    expect(over.body).toContain(`over ${cap} bytes`);
    expect(over.body).not.toContain('<form');
    fs.writeFileSync(itemFile, big.slice(0, cap));
    expect((await confirm()).body).toContain('<form');
  });

  it("gives no token to a load that is not a page, so a page in the frame cannot push the owner's out", async () => {
    const token = tokenOf((await confirm()).body);
    for (let i = 0; i < TOKEN_STORE; i++) {
      const reply = await board.send('GET', '/move?item=alpha-1&to=Done', { host: HOST, 'sec-fetch-dest': 'image' });
      expect(reply.status).toBe(400);
      expect(reply.body).not.toContain('<form');
    }
    expect(JSON.parse(board.log.at(-1)!).error).toBe('not a page load');
    board.clock.now += 1000;
    expect((await post(token)).status).toBe(200);
    // Control: a page load says so.
    const page = await board.send('GET', '/move?item=alpha-1&to=Gap', { host: HOST, 'sec-fetch-dest': 'document' });
    expect(page.body).toContain('<form');
  });

  it('answers 500 with no button when the workbench has no projects folder', async () => {
    fs.rmSync(path.join(workbench, 'projects'), { recursive: true });
    const reply = await confirm();
    expect(reply.status).toBe(500);
    expect(reply.body).not.toContain('<form');
  });

  it('posts the token and a tick box; the button shows only once it is ticked, then takes no tap for a second', async () => {
    const page = (await confirm()).body;
    const form = /<form method="post" action="\/move">(.*?)<\/form>/.exec(page)![1];
    expect([...form.matchAll(/name="([^"]+)"/g)].map((match) => match[1])).toEqual(['token', 'tick']);
    // Whole, since the style below needs the box and the button side by side, and a box that starts unticked.
    expect(form).toContain(
      '<input class="tick" type="checkbox" id="tick" name="tick" autocomplete="off">' +
        '<label for="tick">This is the move I want</label><button class="confirm" type="submit">',
    );
    expect(page).toContain('<link rel="stylesheet" href="/board.css">');
    const css = fs.readFileSync(path.join(import.meta.dirname, 'board.css'), 'utf8');
    expect(css).toMatch(/\n\.confirm \{[^}]*visibility: hidden;/);
    expect(css).toMatch(/\.tick:checked ~ \.confirm \{\s*visibility: visible;\s*animation:\s*fade-in 1s,\s*arm 1s;/);
    expect(css).toMatch(/@keyframes arm \{\s*from,\s*to \{\s*pointer-events: none;\s*\}\s*\}/);
  });

  it('carries its own headers on every response, refusals and the recorded page included', async () => {
    const replies = [
      await confirm(),
      await board.send('GET', '/move?item=nope'),
      await move(board, 'alpha-1', 'Done'),
      await post('unknown'),
      await board.send('PUT', '/move', { host: HOST }),
    ];
    for (const reply of replies) {
      expect(reply.headers).toMatchObject({
        'content-security-policy': "default-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'",
        'cross-origin-opener-policy': 'same-origin',
        'referrer-policy': 'same-origin',
      });
    }
  });
});

describe('a recorded move', () => {
  it('appends one line, keeps one copy whose hash is on the line, and says move #n with a way back', async () => {
    const bytes = fs.readFileSync(itemFile);
    const reply = await move(board, 'alpha-1', 'In review');
    expect(reply.status).toBe(200);
    expect(reply.body).toContain('<h1>Move #1</h1>');
    expect(reply.body).toContain('alpha-1 from In progress to In review, recorded.');
    expect(reply.body).toContain('<a href="/">Back to the board</a>');
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    const date = new Date(board.clock.now);
    expect(lines()).toEqual([
      {
        n: 1,
        time: localIsoTime(date, -date.getTimezoneOffset()),
        item: 'alpha-1',
        from: 'In progress',
        to: 'In review',
        login: 'owner@example.com',
        sha256,
      },
    ]);
    expect(fs.readdirSync(confirmedDir())).toEqual(['1.md']);
    expect(fs.readFileSync(path.join(confirmedDir(), '1.md'))).toEqual(bytes);
  });

  it('records the move the page showed, whatever else the POST carries', async () => {
    const token = tokenOf((await confirm()).body);
    board.clock.now += 1000;
    await post(token, TAP, '&item=beta-9&to=Done&from=Gap&login=someone');
    expect(lines()[0]).toMatchObject({
      item: 'alpha-1',
      from: 'In progress',
      to: 'In review',
      login: 'owner@example.com',
    });
  });

  it('numbers moves from 1 up by one, and carries on after a restart', async () => {
    await move(board, 'alpha-1', 'In review');
    await move(board, 'alpha-1', 'Done');
    await board.close();
    board = await startBoard({ workbench, exports });
    await move(board, 'alpha-1', 'Gap');
    expect(lines().map((line) => line.n)).toEqual([1, 2, 3]);
  });

  it("numbers a move after the file's last line, whatever came before it", async () => {
    write(movesFile(), `${JSON.stringify({ n: 41, time: '2026-01-01T00:00:00-08:00', item: 'alpha-1' })}\n`);
    await move(board, 'alpha-1', 'Done');
    expect(lines().map((line) => line.n)).toEqual([41, 42]);
  });

  it('takes no method but GET and POST, a token that would be good included', async () => {
    const token = tokenOf((await confirm()).body);
    board.clock.now += 1000;
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      const reply = await board.send(method, '/move', TAP, ticked(token));
      expect(reply.status, method).toBe(405);
    }
    expect(recorded()).toBe('nothing');
  });
});

describe('a refused move', () => {
  it('is refused under a second after the page and recorded at a second', async () => {
    const early = tokenOf((await confirm()).body);
    board.clock.now += 999;
    await expectRefused(() => post(early), 'too soon after the page');
    const onTime = tokenOf((await confirm()).body);
    board.clock.now += 1000;
    expect((await post(onTime)).status).toBe(200);
  });

  it('refuses a POST without the tick, and spends its token', async () => {
    const token = tokenOf((await confirm()).body);
    board.clock.now += 1000;
    await expectRefused(() => board.send('POST', '/move', TAP, `token=${token}`), 'not ticked');
    await expectRefused(() => post(token), 'token already used');
  });

  it('refuses a Sec-Fetch-Site that is not same-origin, and one that is missing for its own reason', async () => {
    await expectRefused(() => move(board, 'alpha-1', 'Done', { ...TAP, 'sec-fetch-site': 'cross-site' }), 'cross-site');
    const { 'sec-fetch-site': _site, ...absent } = TAP;
    const reply = await expectRefused(() => move(board, 'alpha-1', 'Done', absent), 'no Sec-Fetch-Site');
    expect(reply.body).toContain('It did not say where it came from.');
  });

  it('refuses a Sec-Fetch-User that is missing or not ?1', async () => {
    const { 'sec-fetch-user': _user, ...missing } = TAP;
    await expectRefused(() => move(board, 'alpha-1', 'Done', missing), 'not a user tap');
    await expectRefused(() => move(board, 'alpha-1', 'Done', { ...TAP, 'sec-fetch-user': '?0' }), 'not a user tap');
  });

  it("refuses an Origin that is missing, null, or not exactly the board's", async () => {
    const { origin: _origin, ...missing } = TAP;
    await expectRefused(() => move(board, 'alpha-1', 'Done', missing), 'wrong origin');
    const names = [`http://${HOST}`, 'https://board.example.ts.net', `https://${HOST}.evil`];
    for (const origin of ['null', ...names, `https://${PARTICLE_LIFE_HOST}`]) {
      const reply = await expectRefused(() => move(board, 'alpha-1', 'Done', { ...TAP, origin }), 'wrong origin');
      expect(reply.status).toBe(403);
    }
  });

  it("refuses a login that is missing or not the owner's", async () => {
    const { 'tailscale-user-login': _login, ...missing } = TAP;
    await expectRefused(() => move(board, 'alpha-1', 'Done', missing), "not the owner's login");
    await expectRefused(
      () => move(board, 'alpha-1', 'Done', { ...TAP, 'tailscale-user-login': 'someone@example.com' }),
      "not the owner's login",
    );
  });

  it('refuses when the item file changed by one byte since the page, or is gone', async () => {
    let token = tokenOf((await confirm()).body);
    fs.appendFileSync(itemFile, ' ');
    board.clock.now += 1000;
    await expectRefused(() => post(token), 'item file changed');
    token = tokenOf((await confirm()).body);
    fs.rmSync(itemFile);
    board.clock.now += 1000;
    await expectRefused(() => post(token), 'item file changed');
  });

  it('refuses a missing or unknown token', async () => {
    await expectRefused(() => board.send('POST', '/move', TAP, ''), 'no token');
    await expectRefused(() => post('not-a-token'), 'unknown token');
  });

  it('records a token once, says so when it comes again, and never logs it', async () => {
    const token = tokenOf((await confirm()).body);
    board.clock.now += 1000;
    expect((await post(token)).status).toBe(200);
    const again = await expectRefused(() => post(token), 'token already used');
    expect(again.body).toContain('This confirm was already used');
    expect(lines()).toHaveLength(1);
    // The log line has the headers only: the token, sent in the body, is in none of them.
    expect(board.log.filter((line) => line.includes('"POST"'))).toHaveLength(2);
    expect(board.log.join('\n')).not.toContain(token);
  });

  it('refuses a token past its lifetime', async () => {
    const token = tokenOf((await confirm()).body);
    board.clock.now += TOKEN_LIFE_MS + 1;
    await expectRefused(() => post(token), 'token expired');
  });

  it('drops the oldest token when one more page is rendered than the store holds', async () => {
    const oldest = tokenOf((await confirm()).body);
    const second = tokenOf((await confirm()).body);
    for (let i = 1; i < TOKEN_STORE; i++) await confirm();
    board.clock.now += 1000;
    await expectRefused(() => post(oldest), 'unknown token');
    expect((await post(second)).status).toBe(200);
  });

  it('refuses a token rendered before a restart', async () => {
    const token = tokenOf((await confirm()).body);
    await board.close();
    board = await startBoard({ workbench, exports });
    board.clock.now += 1000;
    await expectRefused(() => post(token), 'unknown token');
  });

  it("refuses a move past the day's cap, which holds across a restart; yesterday's moves don't count", async () => {
    const date = new Date(board.clock.now);
    const today = localIsoTime(date, -date.getTimezoneOffset());
    const yesterday = localIsoTime(new Date(board.clock.now - 86_400_000), -date.getTimezoneOffset());
    const line = (n: number, time: string) => `${JSON.stringify({ n, time, item: 'alpha-1' })}\n`;
    let text = line(1, yesterday);
    for (let n = 2; n <= DAILY_MOVE_CAP; n++) text += line(n, today);
    write(movesFile(), text);
    expect((await move(board, 'alpha-1', 'Done')).status).toBe(200);
    const capped = await expectRefused(() => move(board, 'alpha-1', 'Gap'), 'daily cap');
    expect(capped.body).toContain(`cap of ${DAILY_MOVE_CAP} moves is reached`);
    await board.close();
    board = await startBoard({ workbench, exports });
    await expectRefused(() => move(board, 'alpha-1', 'Gap'), 'daily cap');
  });

  it("counts the cap by the host's local day", async () => {
    const zone = process.env.TZ;
    process.env.TZ = 'America/Los_Angeles';
    try {
      let text = '';
      for (let n = 1; n <= DAILY_MOVE_CAP; n++) {
        text += `${JSON.stringify({ n, time: '2026-12-20T09:00:00-08:00', item: 'alpha-1' })}\n`;
      }
      write(movesFile(), text);
      // 21:00 on the 20th in Los Angeles, already the 21st in UTC.
      board.clock.now = Date.parse('2026-12-21T05:00:00Z');
      await expectRefused(() => move(board, 'alpha-1', 'Done'), 'daily cap');
      // 00:30 on the 21st in Los Angeles.
      board.clock.now = Date.parse('2026-12-21T08:30:00Z');
      expect((await move(board, 'alpha-1', 'Done')).status).toBe(200);
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  it('refuses a body over 4 KB as soon as it passes the cap, once, without waiting for the rest', async () => {
    const token = tokenOf((await confirm()).body);
    board.clock.now += 1000;
    const before = recorded();
    const reply = await new Promise<Reply>((resolve) => {
      const req = http.request(
        { host: '127.0.0.1', port: board.port, path: '/move', method: 'POST', headers: TAP },
        (res) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => (text += chunk));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
        },
      );
      // The server may close the socket on the rest of the body; the answer is what this test reads.
      req.on('error', () => {});
      // Written, never ended: the answer must not wait for the end. Large enough to arrive in several
      // chunks, so the reader must also stop at the first one past the cap or it answers twice.
      req.write(`token=${token}&pad=${'x'.repeat(256 * 1024)}`);
    });
    expect(reply.status).toBe(413);
    expect(reply.body).toContain('The move was not recorded');
    expect(recorded()).toBe(before);
    expect(JSON.parse(board.log.at(-1)!).error).toBe('body too large');
  });

  it('spends the token: the same POST with the fault put right is still refused', async () => {
    const token = tokenOf((await confirm()).body);
    await expectRefused(() => post(token), 'too soon after the page');
    board.clock.now += 1000;
    await expectRefused(() => post(token), 'token already used');
  });
});

describe('failing closed', () => {
  it('refuses and creates nothing when the exports folder is missing', async () => {
    const missing = path.join(root, 'no-such-exports');
    await board.close();
    board = await startBoard({ workbench, exports: missing });
    const reply = await move(board, 'alpha-1', 'Done');
    expect(reply.status).toBe(500);
    expect(reply.body).toContain('The move was not recorded');
    expect(fs.existsSync(missing)).toBe(false);
    expect(JSON.parse(board.log.at(-1)!).error).toBe(`no exports folder at ${missing}`);
  });

  it('answers the refusal page and records nothing when a check throws', async () => {
    const token = tokenOf((await confirm()).body);
    fs.rmSync(path.join(workbench, 'projects'), { recursive: true });
    board.clock.now += 1000;
    const reply = await post(token);
    expect(reply.status).toBe(500);
    expect(reply.body).toContain('The move was not recorded');
    expect(recorded()).toBe('nothing');
  });

  it('leaves no line without its copy when a write step throws, and the next move takes the same number', async () => {
    await move(board, 'alpha-1', 'In review');
    const confirmed = confirmedDir();
    const failures: [string, () => void, () => void][] = [
      [
        'the folder',
        () => {
          fs.renameSync(confirmed, `${confirmed}.kept`);
          write(confirmed, 'a file where the folder goes');
        },
        () => {
          fs.rmSync(confirmed);
          fs.renameSync(`${confirmed}.kept`, confirmed);
        },
      ],
      [
        'the copy',
        () =>
          vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
            throw new Error('copy failed');
          }),
        () => {},
      ],
      [
        'the line, after some of its bytes land',
        () => {
          const real = fs.writeFileSync;
          vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
            if (!String(data).startsWith('{"n"')) return real(file, data, options);
            fs.writeSync(file as number, String(data).slice(0, 10));
            throw new Error('disk full');
          });
        },
        () => {},
      ],
    ];
    for (const [step, fail, undo] of failures) {
      const moves = fs.readFileSync(movesFile(), 'utf8');
      fail();
      const reply = await move(board, 'alpha-1', 'Done');
      vi.restoreAllMocks();
      undo();
      expect(reply.status, step).toBe(500);
      expect(reply.body, step).toContain('The move was not recorded');
      expect(fs.readFileSync(movesFile(), 'utf8'), step).toBe(moves);
    }
    // Another item takes the number the failed moves would have had, and its copy is the only one under it.
    write(path.join(workbench, 'projects', 'beta', 'items', 'beta-2.md'), item('ToDo', 'Another'));
    expect((await move(board, 'beta-2', 'Done')).status).toBe(200);
    expect(lines().map((line) => [line.n, line.item])).toEqual([
      [1, 'alpha-1'],
      [2, 'beta-2'],
    ]);
    expect(fs.readdirSync(confirmedDir()).sort()).toEqual(['1.md', '2.md']);
    for (const line of lines()) {
      const copy = fs.readFileSync(path.join(confirmedDir(), `${line.n}.md`));
      expect(crypto.createHash('sha256').update(copy).digest('hex')).toBe(line.sha256);
    }
  });
});
