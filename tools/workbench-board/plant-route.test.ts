/**
 * The plant page through the real server: the guard in front of its tap, and
 * its confinement to `agent-share/plants/` below the anchor.
 */
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { HOST, LOGIN, PARTICLE_LIFE_HOST, type Reply, send } from './harness.js';
import { createBoardServer } from './server.js';
import { SITE_CAP } from './workbench.js';

// A hook run with the tap's decision inputs, just before it returns: between the server's count of the inbox and its append.
type DecideArgs = Parameters<typeof import('./plants.js').decideTap>;
const between = vi.hoisted(() => ({ hook: undefined as ((...args: DecideArgs) => void) | undefined }));
vi.mock('./plants.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./plants.js')>();
  return {
    ...actual,
    decideTap: (...args: Parameters<typeof actual.decideTap>) => {
      between.hook?.(...args);
      return actual.decideTap(...args);
    },
  };
});

const WRITE = {
  host: HOST,
  origin: `https://${HOST}`,
  'tailscale-user-login': LOGIN,
  'content-type': 'application/json',
};
const TAP = '{"plant":"pothos","type":"water"}';
const STATUS = JSON.stringify({
  plants: { pothos: { name: 'Pothos', last_water: '2026-12-08', due: '2026-12-19', confidence: 'rough' } },
  chores: {},
});

let anchor: string;
let plants: string;
let elsewhere: string;
/** The server's one log line per request. */
let logged: string[];

beforeEach(() => {
  anchor = fs.mkdtempSync(path.join(os.tmpdir(), 'plants-'));
  plants = path.join(anchor, 'agent-share', 'plants');
  fs.mkdirSync(plants, { recursive: true });
  fs.writeFileSync(path.join(plants, 'status.json'), STATUS);
  fs.writeFileSync(path.join(plants, 'inbox.jsonl'), '');
  // A neighbor the route must never reach, and a place a planted link could point to.
  fs.mkdirSync(path.join(anchor, 'agent-share', 'pets'));
  fs.writeFileSync(path.join(anchor, 'agent-share', 'pets', 'records.md'), 'private');
  elsewhere = path.join(anchor, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.writeFileSync(path.join(elsewhere, 'status.json'), STATUS);
  fs.writeFileSync(path.join(elsewhere, 'inbox.jsonl'), '');
  between.hook = undefined;
  logged = [];
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(anchor, { recursive: true, force: true });
});

async function request(
  method: string,
  rawPath: string,
  headers: Record<string, string>,
  body?: string,
  chunked = false,
): Promise<Reply> {
  const server = createBoardServer({
    host: HOST,
    workbench: anchor,
    exports: anchor,
    login: LOGIN,
    plantsAnchor: anchor,
    runningList: '/none',
    log: (line) => logged.push(line),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const sent = { ...headers };
    if (body !== undefined && !chunked) sent['content-length'] = `${Buffer.byteLength(body)}`;
    return await send(port, method, rawPath, sent, body);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const inbox = () => fs.readFileSync(path.join(plants, 'inbox.jsonl'), 'utf8');
const tap = (headers: Record<string, string> = WRITE, body = TAP) => request('POST', '/plants/tap', headers, body);

describe('plant route', () => {
  it('shows the cards and its script, and a tap appends one line and says when', async () => {
    const page = await request('GET', '/plants/log', { host: HOST });
    expect(page.status).toBe(200);
    expect(page.body).toContain('<h3>Pothos</h3>');
    expect(page.body).toContain('<script src="/plant-taps.js" defer></script>');
    const script = await request('GET', '/plant-taps.js', { host: HOST });
    expect(script.headers['content-type']).toBe('text/javascript; charset=utf-8');

    const reply = await tap();
    expect(reply.status).toBe(200);
    const { ts } = JSON.parse(reply.body);
    expect(inbox()).toBe(`${JSON.stringify({ ts, plant: 'pothos', type: 'water', obs: null, src: 'page' })}\n`);
  });

  it('undoes a tap through the same guard, and lists it at /plants/taps with nothing else from the inbox', async () => {
    const { ts, name } = JSON.parse((await tap()).body);
    expect(name).toBe('Pothos');
    const undo = JSON.stringify({ plant: 'pothos', type: 'undo', of: ts });
    expect((await tap({ ...WRITE, origin: 'https://evil.example' }, undo)).status).toBe(403);
    const undone = JSON.parse((await tap(WRITE, undo)).body).ts;
    fs.appendFileSync(path.join(plants, 'inbox.jsonl'), '{"ts":"2026-12-19T09:00:00-08:00","src":"model"}\n');
    const before = inbox();

    const listed = await request('GET', '/plants/taps', { host: HOST });
    expect(listed.status).toBe(200);
    expect(listed.headers['content-type']).toBe('application/json');
    expect(JSON.parse(listed.body)).toEqual([{ ts, plant: 'pothos', name: 'Pothos', type: 'water', undone }]);
    expect(inbox()).toBe(before);
    planted['inbox.jsonl as a link']();
    expect((await request('GET', '/plants/taps', { host: HOST })).status).toBe(500);
  });

  it('refuses a bad Origin with 403', async () => {
    for (const origin of ['https://evil.example', `https://${PARTICLE_LIFE_HOST}`]) {
      expect(await tap({ ...WRITE, origin })).toMatchObject({ status: 403, body: '{"error":"wrong origin"}' });
    }
    expect(inbox()).toBe('');
  });

  it('refuses a missing login with 403', async () => {
    const { 'tailscale-user-login': _login, ...noLogin } = WRITE;
    expect((await tap(noLogin)).status).toBe(403);
    expect(inbox()).toBe('');
  });

  it('refuses OPTIONS, a body over the cap and a body with no Content-Length, and never sends a CORS header', async () => {
    const replies = [
      await request('OPTIONS', '/plants/tap', { ...WRITE, 'access-control-request-method': 'POST' }),
      await tap(WRITE, JSON.stringify({ plant: 'pothos', type: 'water', pad: 'x'.repeat(300) })),
      await request('POST', '/plants/tap', { ...WRITE, 'transfer-encoding': 'chunked' }, TAP, true),
      await tap(),
    ];
    expect(replies.map((reply) => reply.status)).toEqual([405, 413, 411, 200]);
    for (const reply of replies) {
      expect(Object.keys(reply.headers).filter((name) => name.startsWith('access-control-'))).toEqual([]);
    }
    expect(inbox().split('\n').filter(Boolean)).toHaveLength(1);
  });

  it('appends nothing for a tap the page does not offer, or a write to any other path', async () => {
    expect((await tap(WRITE, '{"plant":"pothos","type":"fertilize"}')).status).toBe(400);
    expect((await request('POST', '/', WRITE, TAP)).status).toBe(404);
    expect(inbox()).toBe('');
  });

  it('answers 500 with no agent-share/plants/, creates nothing, and logs why', async () => {
    fs.rmSync(plants, { recursive: true });
    expect((await tap()).status).toBe(500);
    expect(fs.existsSync(plants)).toBe(false);
    expect(JSON.parse(logged[0]).error).toBe(`no agent-share/plants folder below ${anchor}`);
  });

  it('refuses the tap and says so when inbox.jsonl does not exist, and does not create it', async () => {
    fs.rmSync(path.join(plants, 'inbox.jsonl'));
    const reply = await tap();
    expect(reply.status).toBe(409);
    expect(JSON.parse(reply.body).error).toBe('plants/inbox.jsonl does not exist, and this server never creates it');
    expect(fs.existsSync(path.join(plants, 'inbox.jsonl'))).toBe(false);
    expect(JSON.parse(logged.at(-1)!).error).toBeUndefined();
  });

  // Each case plants what a seat that can write agent-share could; none may lead the route out of plants/.
  const planted: Record<string, () => void> = {
    'status.json as a link': () => {
      fs.rmSync(path.join(plants, 'status.json'));
      fs.symlinkSync(path.join(elsewhere, 'status.json'), path.join(plants, 'status.json'));
    },
    'inbox.jsonl as a link': () => {
      fs.rmSync(path.join(plants, 'inbox.jsonl'));
      fs.symlinkSync(path.join(elsewhere, 'inbox.jsonl'), path.join(plants, 'inbox.jsonl'));
    },
    'plants/ as a link': () => {
      fs.rmSync(plants, { recursive: true });
      fs.symlinkSync(elsewhere, plants);
    },
  };

  it.each(Object.keys(planted))('refuses a tap with %s, and appends nowhere', async (name) => {
    planted[name]();
    expect((await tap()).status).toBe(500);
    expect(fs.readFileSync(path.join(elsewhere, 'inbox.jsonl'), 'utf8')).toBe('');
  });

  // What a seat could do to inbox.jsonl after the server has counted today's taps and before it appends.
  const swaps: Record<string, () => void> = {
    removed: () => fs.rmSync(path.join(plants, 'inbox.jsonl')),
    'replaced by a link': () => planted['inbox.jsonl as a link'](),
  };

  it.each(Object.keys(swaps))(
    'never creates inbox.jsonl or follows a link to it when it is %s between the count and the append',
    async (name) => {
      between.hook = swaps[name];
      await tap();
      expect(fs.lstatSync(path.join(plants, 'inbox.jsonl'), { throwIfNoEntry: false })?.isFile() ?? false).toBe(false);
      expect(fs.readFileSync(path.join(elsewhere, 'inbox.jsonl'), 'utf8')).toBe('');
    },
  );

  it("takes a tap when the inbox is over 4 MiB, reading only the inbox's last 64 KiB", async () => {
    const inboxPath = path.join(plants, 'inbox.jsonl');
    const old = `${JSON.stringify({ ts: '2020-01-01T09:00:00-08:00', plant: 'pothos', type: 'water', obs: null, src: 'page' })}\n`;
    fs.writeFileSync(inboxPath, old.repeat(Math.ceil((4 * 1024 * 1024) / old.length) + 1));
    const before = fs.statSync(inboxPath).size;
    let read = 0;
    between.hook = (_body, _status, inbox) => (read = Buffer.byteLength(inbox));
    const reply = await tap();
    expect(read).toBe(64 * 1024);
    expect(reply.status).toBe(200);
    const { ts } = JSON.parse(reply.body);
    const line = `${JSON.stringify({ ts, plant: 'pothos', type: 'water', obs: null, src: 'page' })}\n`;
    expect(fs.statSync(inboxPath).size).toBe(before + Buffer.byteLength(line));
  });

  it("stamps a tap with the server's own zone offset", async () => {
    const zone = process.env.TZ;
    process.env.TZ = 'Asia/Kolkata';
    try {
      const { ts } = JSON.parse((await tap()).body);
      expect(ts).toMatch(/\+05:30$/);
      expect(Math.abs(new Date(ts).getTime() - Date.now())).toBeLessThan(60_000);
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  it('refuses a status.json over 4 MiB', async () => {
    fs.writeFileSync(path.join(plants, 'status.json'), STATUS + ' '.repeat(4 * 1024 * 1024));
    expect((await request('GET', '/plants/log', { host: HOST })).status).toBe(500);
    expect(JSON.parse(logged.at(-1)!).error).toContain('over');
  });

  it('refuses the page with status.json as a link', async () => {
    planted['status.json as a link']();
    expect((await request('GET', '/plants/log', { host: HOST })).status).toBe(500);
  });

  it('closes every descriptor it opens, for the page, the recent taps, a tap, a refusal, an oversized file and a missing inbox', async () => {
    const open = new Set<number>();
    const openSync = fs.openSync;
    const closeSync = fs.closeSync;
    vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      const fd = openSync(file, flags, mode);
      open.add(fd);
      return fd;
    });
    vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
      open.delete(fd);
      closeSync(fd);
    });
    expect((await request('GET', '/plants/log', { host: HOST })).status).toBe(200);
    expect((await request('GET', '/plants/taps', { host: HOST })).status).toBe(200);
    expect((await tap()).status).toBe(200);
    expect((await tap(WRITE, '{"plant":"fern","type":"water"}')).status).toBe(400);
    fs.writeFileSync(path.join(plants, 'status.json'), STATUS + ' '.repeat(4 * 1024 * 1024));
    expect((await request('GET', '/plants/log', { host: HOST })).status).toBe(500);
    fs.writeFileSync(path.join(plants, 'status.json'), STATUS);
    fs.rmSync(path.join(plants, 'inbox.jsonl'));
    expect((await tap()).status).toBe(409);
    expect(open).toEqual(new Set());
  });

  it('changes nothing in agent-share but plants/inbox.jsonl', async () => {
    const snapshot = () =>
      fs
        .readdirSync(anchor, { recursive: true, withFileTypes: true })
        .map((entry) => {
          const file = path.join(entry.parentPath, entry.name);
          const stat = fs.lstatSync(file);
          return `${file} ${stat.size} ${stat.mtimeMs}`;
        })
        .sort();
    const before = snapshot();
    expect((await tap()).status).toBe(200);
    const changed = snapshot().filter((line) => !before.includes(line));
    expect(changed).toHaveLength(1);
    expect(changed[0]).toContain(path.join(plants, 'inbox.jsonl'));
  });
});

describe('plant site', () => {
  let site: string;
  const get = (rawPath: string) => request('GET', rawPath, { host: HOST });
  /** Where `/plants` sends the browser, and what the log says of it. */
  const opened = async () => {
    const reply = await get('/plants');
    expect(reply.status).toBe(302);
    expect(reply.body).toBe('');
    return { to: reply.headers.location, error: JSON.parse(logged.at(-1)!).error };
  };

  beforeEach(() => {
    site = path.join(plants, 'site');
    fs.writeFileSync(path.join(elsewhere, 'index.html'), 'the plant page');
  });

  it("opens the plant site from /plants, and the board's own page when it cannot be served, logging why", async () => {
    expect(await opened()).toEqual({ to: '/plants/log', error: 'no folder agent-share/plants/site' });
    fs.mkdirSync(site);
    expect(await opened()).toMatchObject({ to: '/plants/log', error: expect.stringContaining('ENOENT') });
    expect((await get('/plants/site/index.html')).status).toBe(404);
    fs.writeFileSync(path.join(site, 'index.html'), Buffer.alloc(SITE_CAP + 1));
    expect(await opened()).toEqual({ to: '/plants/log', error: `over ${SITE_CAP} bytes` });
    fs.writeFileSync(path.join(site, 'index.html'), 'the plant page');
    expect(await opened()).toEqual({ to: '/plants/site/index.html', error: undefined });
    expect((await get('/plants/site/index.html')).body).toBe('the plant page');
  });

  it('refuses a page that links out of the tailnet, at /plants and by its own address, logging why', async () => {
    fs.mkdirSync(site);
    const error = 'index.html: a link out of the tailnet: https://example.com/';
    fs.writeFileSync(path.join(site, 'index.html'), '<a href="https://example.com/">x</a>');
    expect(await opened()).toEqual({ to: '/plants/log', error });
    const reply = await get('/plants/site/index.html');
    expect(reply).toMatchObject({ status: 404, body: 'not found\n' });
    expect(JSON.parse(logged.at(-1)!).error).toBe(error);

    fs.writeFileSync(path.join(site, 'index.html'), '<a href="https://nas.example.ts.net/">x</a>');
    expect((await opened()).to).toBe('/plants/site/index.html');
    expect((await get('/plants/site/index.html')).status).toBe(200);

    fs.mkdirSync(path.join(site, 'old'));
    fs.writeFileSync(path.join(site, 'old', 'fern.html'), '<a href="https://example.com/">x</a>');
    expect((await get('/plants/site/old/fern.html')).status).toBe(404);
    expect(JSON.parse(logged.at(-1)!).error).toBe('old/fern.html: a link out of the tailnet: https://example.com/');
  });

  it('refuses a site/ that is itself a link, and serves the same files in a plain folder', async () => {
    fs.symlinkSync(elsewhere, site);
    const reply = await get('/plants/site/index.html');
    expect(reply.status).toBe(404);
    expect(reply.body).toBe('not found\n');
    expect(await opened()).toMatchObject({ to: '/plants/log', error: expect.stringContaining('refusing') });

    fs.unlinkSync(site);
    fs.cpSync(elsewhere, site, { recursive: true });
    expect((await get('/plants/site/index.html')).body).toBe('the plant page');
    expect((await opened()).to).toBe('/plants/site/index.html');
  });

  it('serves nothing else in agent-share, .html files and the plant data included', async () => {
    fs.mkdirSync(site);
    fs.writeFileSync(path.join(site, 'note.html'), 'in the site');
    fs.writeFileSync(path.join(plants, 'note.html'), 'private');
    fs.writeFileSync(path.join(anchor, 'agent-share', 'note.html'), 'private');
    const data = ['status.json', 'inbox.jsonl', 'timeline.json', 'history.json'];
    for (const name of data) fs.writeFileSync(path.join(plants, name), 'private');
    for (const name of ['note.html', ...data]) {
      for (const folder of ['/plants', '/plants/site/..', '/plants/site/%2e%2e', '/plants/site/../..', '']) {
        const reply = await get(`${folder}/${name}`);
        expect(reply.status, `${folder}/${name}`).toBe(404);
        expect(reply.body, `${folder}/${name}`).toBe('not found\n');
      }
    }
    expect((await get('/plants/site/note.html')).body).toBe('in the site');
  });
});
