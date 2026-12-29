/**
 * Particle Life's listener beside the board's in one process, each on its own
 * loopback port, with raw request paths.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type Board, HOST, LOGIN, PARTICLE_LIFE_HOST, fixture, send, startBoard, write } from './harness.js';
import { fileNames, startParticleLife } from './particle-life.js';

const POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; form-action 'none'; base-uri 'none'; " +
  "frame-ancestors 'none'";
const COMMIT = 'a'.repeat(40);

let root: string;
let files: string;
let board: Board;
let server: http.Server;
let port: number;
let log: string[];

/** An export folder as export-particle-life.sh leaves it, with `current` naming it. */
function exported(name: string, commit: string, index: string): string {
  const exports = path.join(root, 'particle-life');
  write(path.join(exports, name, 'files', 'index.html'), index);
  write(path.join(exports, name, 'commit'), `${commit}\n`);
  fs.rmSync(path.join(exports, 'current'), { force: true });
  fs.symlinkSync(path.join(exports, name), path.join(exports, 'current'));
  return path.join(exports, name, 'files');
}

function start(onPort = 0): http.Server | null {
  const exports = path.join(root, 'particle-life');
  return startParticleLife({ host: PARTICLE_LIFE_HOST, exports, log: (line) => log.push(line) }, onPort);
}

const close = (stopping: http.Server) => new Promise((resolve) => stopping.close(resolve));

beforeEach(async () => {
  const made = fixture();
  root = made.root;
  log = [];
  files = exported('one', COMMIT, 'particle life page');
  board = await startBoard(made);
  server = start()!;
  await new Promise((resolve) => server.once('listening', resolve));
  ({ port } = server.address() as AddressInfo);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await close(server);
  await board.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const ask = (method: string, rawPath: string, headers: Record<string, string> = {}) =>
  send(port, method, rawPath, { host: PARTICLE_LIFE_HOST, ...headers });

/** What comes back for bytes sent as they are, headers included. */
function raw(text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(text));
    let reply = '';
    socket.on('data', (chunk) => (reply += chunk.toString('utf8')));
    socket.on('end', () => resolve(reply));
    socket.on('error', reject);
  });
}

describe('particle life listener', () => {
  it('serves the three types it knows, at the root and below, with the exact policy', async () => {
    write(path.join(files, 'page.css'), 'css');
    write(path.join(files, 'world', 'page.js'), 'js');
    const expected = {
      '/': ['text/html; charset=utf-8', 'particle life page'],
      '/index.html': ['text/html; charset=utf-8', 'particle life page'],
      '/page.css': ['text/css; charset=utf-8', 'css'],
      '/world/page.js': ['text/javascript; charset=utf-8', 'js'],
      '/world/%70age.js': ['text/javascript; charset=utf-8', 'js'],
    };
    for (const [rawPath, [type, body]] of Object.entries(expected)) {
      const reply = await ask('GET', rawPath);
      expect(reply, rawPath).toMatchObject({ status: 200, body });
      expect(reply.headers, rawPath).toMatchObject({
        'content-type': type,
        'content-security-policy': POLICY,
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'cache-control': 'no-store',
      });
    }
  });

  it('puts the same headers on every refusal, the ones Node would answer by itself included', async () => {
    const host = `Host: ${PARTICLE_LIFE_HOST}\r\n`;
    const refusals: [string, number][] = [
      [`GET /missing.js HTTP/1.1\r\n${host}`, 404],
      [`POST / HTTP/1.1\r\n${host}`, 405],
      ['GET / HTTP/1.1\r\nHost: other:1\r\n', 421],
      ['GET / HTTP/1.1\r\n', 421],
      [`POST / HTTP/1.1\r\n${host}Expect: something\r\n`, 405],
      ['NOT HTTP\r\n', 400],
    ];
    for (const [request, status] of refusals) {
      const reply = await raw(`${request}Connection: close\r\n\r\n`);
      expect(reply, request).toMatch(new RegExp(`^HTTP/1\\.1 ${status} `));
      expect(reply, request).toContain(`\r\nContent-Security-Policy: ${POLICY}\r\n`);
      expect(reply, request).toContain('\r\nX-Content-Type-Options: nosniff\r\n');
      expect(reply, request).toContain('\r\nReferrer-Policy: no-referrer\r\n');
      expect(reply, request).toContain('\r\nCache-Control: no-store\r\n');
    }
  });

  it("answers 405 to anything but GET, on the tap's path too", async () => {
    for (const method of ['POST', 'OPTIONS', 'HEAD', 'PUT', 'DELETE']) {
      for (const rawPath of ['/', '/index.html', '/plants/tap', '/move', '/note']) {
        const reply = await ask(method, rawPath, { origin: `https://${PARTICLE_LIFE_HOST}` });
        expect(reply.status, `${method} ${rawPath}`).toBe(405);
      }
    }
  });

  it('is picked by the port, not by the Host, and each port refuses the other Host', async () => {
    const tap = { host: HOST, origin: `https://${HOST}`, 'tailscale-user-login': LOGIN };
    for (const [method, rawPath] of [
      ['GET', '/'],
      ['POST', '/plants/tap'],
    ]) {
      const here = await ask(method, rawPath, tap);
      expect(here).toMatchObject({ status: 421, body: 'wrong host\n' });
      expect(here.headers['content-security-policy']).toBe(POLICY);
    }
    expect(board.log).toEqual([]);

    const there = await board.send('GET', '/', { host: PARTICLE_LIFE_HOST });
    expect(there).toMatchObject({ status: 421, body: 'wrong host\n' });
    expect(log.filter((line) => line.startsWith('{'))).toHaveLength(2);
    expect((await board.send('GET', '/')).body).toContain('Workbench board');
  });

  it('listens on 127.0.0.1 only', () => {
    expect((server.address() as AddressInfo).address).toBe('127.0.0.1');
  });

  // Without the check on each name, `/.x.js`, `/%2ex.js` and `/a/.b/c.js` would be served. The rest would still be a 404:
  // from the decoding, the file type or src/anchored-dir.ts.
  const BAD_PATHS = [
    '/world%2Fpage.js',
    '/world%5Cpage.js',
    '/page.js%00',
    '//page.js',
    '/world//page.js',
    '/%zz.js',
    '/./page.js',
    '/../secret.js',
    '/%2e/page.js',
    '/%2e%2e/secret.js',
    '/world/%2E%2e/page.js',
    '/.git/HEAD',
    '/.eslintrc.json',
    '/.x.js',
    '/%2ex.js',
    '/a/.b/c.js',
  ];

  it('refuses a path with a bad segment', async () => {
    for (const name of ['page.js', 'world/page.js', 'world\\page.js', '../secret.js', '.x.js', 'a/.b/c.js']) {
      write(path.join(files, name), 'never served');
    }
    for (const name of ['.git/HEAD', '.eslintrc.json']) write(path.join(files, name), 'never served');
    for (const rawPath of BAD_PATHS) {
      expect(await ask('GET', rawPath), rawPath).toMatchObject({ status: 404, body: 'not found\n' });
      expect(() => fileNames(rawPath), rawPath).toThrow();
    }
  });

  it('refuses a link out of the export, as a file or a folder', async () => {
    write(path.join(root, 'outside', 'secret.js'), 'secret');
    fs.symlinkSync(path.join(root, 'outside', 'secret.js'), path.join(files, 'link.js'));
    fs.symlinkSync(path.join(root, 'outside'), path.join(files, 'link'));
    for (const rawPath of ['/link.js', '/link/secret.js']) {
      expect(await ask('GET', rawPath), rawPath).toMatchObject({ status: 404, body: 'not found\n' });
    }
  });

  it('refuses any other type, a folder and a FIFO, and answers the next request', async () => {
    for (const name of ['x.md', 'README', 'names.json']) write(path.join(files, name), 'never served');
    fs.mkdirSync(path.join(files, 'folder.js'));
    write(path.join(files, 'world', 'index.html'), 'world page');
    const fifo = path.join(files, 'fifo.js');
    execFileSync('mkfifo', [fifo]);
    // A server that opened the FIFO by its path would stop this whole process; a writer lets it go on, and fail here.
    const writer = spawn('sh', ['-c', 'sleep 1 && : >"$0"', fifo]);
    try {
      for (const rawPath of ['/x.md', '/README', '/names.json', '/folder.js', '/world', '/world/', '/fifo.js']) {
        expect(await ask('GET', rawPath), rawPath).toMatchObject({ status: 404, body: 'not found\n' });
      }
      expect((await ask('GET', '/world/index.html')).body).toBe('world page');
    } finally {
      writer.kill();
    }
  });

  // The policy covers what this server sends; a service worker would answer later loads itself, with no policy.
  it('refuses a script asked for as a service worker', async () => {
    write(path.join(files, 'page.js'), 'js');
    expect((await ask('GET', '/page.js')).status).toBe(200);
    expect((await ask('GET', '/page.js', { 'service-worker': 'script' })).status).toBe(404);
  });

  it('answers 404 when its handler throws, and the board in the same process still answers', async () => {
    vi.spyOn(fs, 'fstatSync').mockImplementationOnce(() => {
      throw new Error('broken');
    });
    expect(await ask('GET', '/')).toMatchObject({ status: 404, body: 'not found\n' });
    expect(JSON.parse(log.at(-1)!).error).toBe('broken');
    expect((await board.send('GET', '/')).status).toBe(200);
  });

  it('answers a request with a cookie as one without, and logs its headers but never the cookie', async () => {
    for (const [method, rawPath] of [
      ['GET', '/'],
      ['GET', '/missing.js'],
      ['POST', '/plants/tap'],
    ]) {
      const { status, body } = await ask(method, rawPath);
      expect(await ask(method, rawPath, { cookie: 'seen=1' })).toMatchObject({ status, body });
    }
    expect(log.join('\n')).not.toContain('seen=1');
    await ask('GET', '/', { origin: 'https://o', 'tailscale-user-login': LOGIN, 'x-forwarded-for': '100.64.0.7' });
    expect(JSON.parse(log.at(-1)!)).toEqual({
      listener: 'particle-life',
      method: 'GET',
      url: '/',
      status: 200,
      host: PARTICLE_LIFE_HOST,
      origin: 'https://o',
      login: LOGIN,
      forwardedFor: '100.64.0.7',
    });
  });
});

describe('the export it serves', () => {
  it('is the one `current` named at the start, whose commit it logs, until the next start', async () => {
    expect(log[0]).toMatch(new RegExp(`^particle-life: listening on 127\\.0\\.0\\.1:\\d+ for .*, export ${COMMIT}$`));
    const next = 'b'.repeat(40);
    exported('two', next, 'the next page');
    expect((await ask('GET', '/')).body).toBe('particle life page');
    await close(server);
    server = start()!;
    await new Promise((resolve) => server.once('listening', resolve));
    ({ port } = server.address() as AddressInfo);
    expect(log.at(-1)).toContain(`export ${next}`);
    expect((await ask('GET', '/')).body).toBe('the next page');
  });

  it('is not served when `current` is missing, and the log says why', () => {
    fs.rmSync(path.join(root, 'particle-life', 'current'));
    expect(start()).toBeNull();
    expect(log.at(-1)).toMatch(/^particle-life: not served: ENOENT/);
  });

  it('is not served when its port is taken, and the board still answers', async () => {
    start(port);
    await vi.waitFor(() => expect(log.at(-1)).toMatch(/^particle-life: not served: .*EADDRINUSE/));
    expect((await board.send('GET', '/')).status).toBe(200);
  });
});
