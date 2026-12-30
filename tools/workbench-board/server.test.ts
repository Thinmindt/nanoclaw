import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  type Board,
  HOST,
  LOGIN,
  PARTICLE_LIFE_HOST,
  TAP,
  fixture,
  item,
  move,
  startBoard,
  ticked,
  tokenOf,
  write,
} from './harness.js';
import { readSettings } from './server.js';

let root: string;
let workbench: string;
let exports: string;
let board: Board;

beforeEach(async () => {
  ({ root, workbench, exports } = fixture());
  write(path.join(workbench, 'board-site', 'index.html'), '<!doctype html><p>The PM page</p>');
  board = await startBoard({ workbench, exports });
});

afterEach(async () => {
  await board.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('workbench board server', () => {
  it("serves a shell at / with no script and one sandboxed frame of the PM's page", async () => {
    const reply = await board.send('GET', '/');
    expect(reply.status).toBe(200);
    expect(reply.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(reply.body.match(/<iframe /g)).toHaveLength(1);
    expect(reply.body).toContain(
      '<iframe sandbox="allow-top-navigation-by-user-activation" src="/site/index.html" title="Workbench board">',
    );
    expect(reply.body).not.toMatch(/<script|column/);
    const csp = reply.headers['content-security-policy'];
    expect(csp).toContain("frame-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('script-src');
    expect(reply.headers['referrer-policy']).toBe('no-referrer');
  });

  it('still serves the shell with no board-site, and 404 for its page', async () => {
    fs.rmSync(path.join(workbench, 'board-site'), { recursive: true });
    expect((await board.send('GET', '/')).status).toBe(200);
    expect((await board.send('GET', '/site/index.html')).status).toBe(404);
    expect(JSON.parse(board.log.at(-1)!).error).toBe('no folder board-site');
    fs.mkdirSync(path.join(workbench, 'board-site'));
    expect((await board.send('GET', '/site/index.html')).status).toBe(404);
  });

  it('runs on the wall clock when no clock is given', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-12-20T17:00:00Z'));
    const wall = await startBoard({ workbench, exports, now: undefined });
    try {
      const early = tokenOf((await wall.send('GET', '/move?item=alpha-1&to=Done')).body);
      expect((await wall.send('POST', '/move', TAP, ticked(early))).status).toBe(425);
      const late = tokenOf((await wall.send('GET', '/move?item=alpha-1&to=Done')).body);
      vi.setSystemTime(Date.now() + 1000);
      expect((await wall.send('POST', '/move', TAP, ticked(late))).status).toBe(200);
    } finally {
      vi.useRealTimers();
      await wall.close();
    }
  });

  it('refuses to start without each of its settings', () => {
    const env = {
      BOARD_HOST: HOST,
      BOARD_WORKBENCH: '/wb',
      BOARD_LOGIN: LOGIN,
      BOARD_PLANTS_ANCHOR: '/home/user',
      BOARD_EXPORTS: '/home/user/exports',
      BOARD_RUNNING_LIST: '/home/user/data/running.json',
      BOARD_PARTICLE_LIFE_HOST: PARTICLE_LIFE_HOST,
      BOARD_PARTICLE_LIFE_EXPORTS: '/home/user/particle-life',
    };
    expect(readSettings(env)).toEqual({
      host: HOST,
      workbench: '/wb',
      login: LOGIN,
      plantsAnchor: '/home/user',
      exports: '/home/user/exports',
      runningList: '/home/user/data/running.json',
      particleLife: { host: PARTICLE_LIFE_HOST, exports: '/home/user/particle-life' },
    });
    for (const name of Object.keys(env)) {
      expect(() => readSettings({ ...env, [name]: '' }), name).toThrow(`${name} is not set`);
    }
  });

  it('refuses any other Host on every route, the bare name without the port included', async () => {
    const paths = ['/', '/site/index.html', '/plants', '/plants/site/index.html', '/plants/log'];
    for (const rawPath of [
      ...paths,
      '/move?item=alpha-1&to=Done',
      '/note?on=alpha-1',
      '/running',
      '/running/stop?id=x',
    ]) {
      for (const host of ['board.example.ts.net', '127.0.0.1:8792', 'evil.example:8444']) {
        expect((await board.send('GET', rawPath, { host })).status, `${host} ${rawPath}`).toBe(421);
      }
    }
    expect((await move(board, 'alpha-1', 'Done', { ...TAP, host: 'board.example.ts.net' })).status).toBe(421);
  });

  it('answers 404 to every path but its own, raw traversal paths included', async () => {
    for (const rawPath of ['/..', '/%2e%2e/', '/projects%2falpha', '//etc/passwd', '/api/moves']) {
      expect((await board.send('GET', rawPath)).status, rawPath).toBe(404);
    }
    const css = await board.send('GET', '/board.css');
    expect(css.status).toBe(200);
    expect(css.headers['content-type']).toBe('text/css; charset=utf-8');
  });

  it('takes a POST on /move, /note, /running/stop and /plants/tap only', async () => {
    const json = { ...TAP, 'content-type': 'application/json', 'content-length': '2' };
    const expected = { '/': 404, '/site/index.html': 405, '/board.css': 404, '/running': 404, '/nothing': 404 };
    for (const [rawPath, status] of Object.entries(expected)) {
      expect((await board.send('POST', rawPath, json, '{}')).status, rawPath).toBe(status);
    }
  });

  it('puts nosniff and no-store on every response and never sets a cookie', async () => {
    const replies = [
      await board.send('GET', '/'),
      await board.send('GET', '/site/index.html'),
      await board.send('GET', '/site/missing.html'),
      await board.send('GET', '/move?item=alpha-1&to=Done'),
      await board.send('GET', '/move?item=nope'),
      await move(board, 'alpha-1', 'Done'),
      await board.send('POST', '/move', TAP, 'token=unknown'),
      await board.send('GET', '/note?on=alpha-1'),
      await board.send('POST', '/note', TAP, 'token=unknown'),
      await board.send('GET', '/nothing'),
      await board.send('GET', '/plants'),
      await board.send('GET', '/plants/site/index.html'),
      await board.send('GET', '/', { host: 'other:1' }),
      await board.send('POST', '/plants/tap', { host: HOST }, '{}'),
    ];
    for (const reply of replies) {
      expect(reply.headers).toMatchObject({ 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
      expect(reply.headers['set-cookie']).toBeUndefined();
    }
  });

  it('answers a request with a cookie as one without, and never logs the cookie', async () => {
    const from = { host: HOST, origin: `https://${PARTICLE_LIFE_HOST}` };
    for (const [method, rawPath] of [
      ['GET', '/'],
      ['GET', '/site/index.html'],
      ['GET', '/plants/log'],
      ['GET', '/move?item=alpha-1&to=Done'],
      ['GET', '/note?on=alpha-1'],
      ['POST', '/plants/tap'],
      ['POST', '/move'],
      ['POST', '/note'],
    ]) {
      // The confirm and note pages carry a new token each time.
      const ask = async (headers: Record<string, string>) => {
        const { status, body } = await board.send(method, rawPath, headers);
        return { status, body: body.replace(/name="token" value="[^"]+"/, '') };
      };
      expect(await ask({ ...from, cookie: 'seen=1' }), `${method} ${rawPath}`).toEqual(await ask(from));
    }
    expect(board.log.join('\n')).not.toContain('seen=1');
  });

  it("answers 405 to OPTIONS from Particle Life's origin on every write route", async () => {
    for (const rawPath of ['/plants/tap', '/move', '/note']) {
      const reply = await board.send('OPTIONS', rawPath, { host: HOST, origin: `https://${PARTICLE_LIFE_HOST}` });
      expect(reply.status, rawPath).toBe(405);
    }
  });

  it('logs one line per request from its headers, with the fetch metadata, and nothing from the body', async () => {
    await board.send(
      'POST',
      '/',
      {
        host: HOST,
        origin: `https://${HOST}`,
        'tailscale-user-login': 'someone@example.com',
        'x-forwarded-for': '100.64.0.7',
        'sec-fetch-site': 'same-origin',
        'sec-fetch-user': '?1',
        'content-type': 'text/plain',
      },
      'body-text-never-logged',
    );
    expect(board.log).toHaveLength(1);
    expect(JSON.parse(board.log[0])).toEqual({
      method: 'POST',
      url: '/',
      status: 403,
      host: HOST,
      origin: `https://${HOST}`,
      login: 'someone@example.com',
      forwardedFor: '100.64.0.7',
      secFetchSite: 'same-origin',
      secFetchUser: '?1',
    });
  });

  it('logs a POST the client abandons before its body ends', async () => {
    await new Promise<void>((resolve) => {
      const socket = net.connect(board.port, '127.0.0.1', () => {
        socket.write(`POST /move HTTP/1.1\r\nHost: ${HOST}\r\nContent-Length: 100\r\n\r\ntoken=abc`);
        setTimeout(() => {
          socket.destroy();
          resolve();
        }, 50);
      });
    });
    // Node also logs the cut body as a client error; the request's own line is the one asserted.
    const posted = () => board.log.map((text) => JSON.parse(text)).find((line) => line.method === 'POST');
    await vi.waitFor(() => expect(posted()).toBeDefined());
    const line = posted();
    expect(line).toMatchObject({ method: 'POST', url: '/move', error: 'request aborted' });
    expect(line.status).toBeUndefined();
  });

  it('answers a request Node cannot parse with a fixed 400 and logs its code and time only', async () => {
    const reply = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(board.port, '127.0.0.1', () => socket.write('NOT HTTP\r\n\r\n'));
      let text = '';
      socket.on('data', (chunk) => (text += chunk.toString('utf8')));
      socket.on('end', () => resolve(text));
      socket.on('error', reject);
    });
    expect(reply).toMatch(/^HTTP\/1\.1 400 Bad Request\r\n/);
    expect(reply).toContain('X-Content-Type-Options: nosniff\r\n');
    expect(reply).toContain('Cache-Control: no-store\r\n');
    const line = JSON.parse(board.log.at(-1)!);
    expect(Object.keys(line)).toEqual(['clientError', 'time']);
    expect(line.clientError).toBe('HPE_INVALID_METHOD');
  });

  it("writes nothing in the workbench or the host's folder, only board/ in the exports and the plant inbox, over every route", async () => {
    write(path.join(workbench, 'projects', 'beta', 'items', 'beta-2.md'), item('ToDo', 'Another'));
    const anchor = path.join(root, 'anchor');
    const plants = path.join(anchor, 'agent-share', 'plants');
    write(path.join(plants, 'status.json'), JSON.stringify({ plants: { pothos: { name: 'Pothos' } }, chores: {} }));
    write(path.join(plants, 'inbox.jsonl'), '');
    const data = path.join(root, 'data');
    const runningList = path.join(data, 'running.json');
    const run = { id: 'run-1', kind: 'playground run', seat: 'Seat', state: 'working', device: 'CPU' };
    const times = { written_at: '2026-12-20T17:00:00Z', requests_read_at: '2026-12-20T17:00:00Z' };
    write(runningList, JSON.stringify({ ...times, running: [{ ...run, started_at: times.written_at }] }));
    await board.close();
    board = await startBoard({ workbench, exports, plantsAnchor: anchor, runningList });
    const snapshot = (dir: string) =>
      fs
        .readdirSync(dir, { recursive: true, withFileTypes: true })
        .map((entry) => {
          const file = path.join(entry.parentPath, entry.name);
          const stat = fs.lstatSync(file);
          return `${file} ${stat.mode} ${stat.size} ${stat.mtimeMs}`;
        })
        .sort();
    const before = [snapshot(workbench), snapshot(data)];
    for (const rawPath of [
      '/',
      '/site/index.html',
      '/board.css',
      '/plants',
      '/plants/log',
      '/move?item=beta-2&to=Done',
      '/running',
    ]) {
      await board.send('GET', rawPath);
    }
    expect((await move(board, 'alpha-1', 'In review')).status).toBe(200);
    const token = tokenOf((await board.send('GET', '/note?on=alpha-1')).body);
    expect((await board.send('POST', '/note', TAP, `token=${token}&text=hello`)).status).toBe(200);
    const stop = tokenOf((await board.send('GET', '/running/stop?id=run-1')).body);
    board.clock.now += 1000;
    expect((await board.send('POST', '/running/stop', TAP, ticked(stop))).status).toBe(200);
    const plantTap = await board.send(
      'POST',
      '/plants/tap',
      { host: HOST, origin: `https://${HOST}`, 'tailscale-user-login': LOGIN, 'content-type': 'application/json' },
      '{"plant":"pothos","type":"water"}',
    );
    expect(plantTap.status).toBe(200);
    expect([snapshot(workbench), snapshot(data)]).toEqual(before);
    expect(fs.readdirSync(exports)).toEqual(['board']);
    expect(fs.readdirSync(plants).sort()).toEqual(['inbox.jsonl', 'status.json']);
    expect(fs.readFileSync(path.join(plants, 'inbox.jsonl'), 'utf8').split('\n').filter(Boolean)).toHaveLength(1);
  });
});
