/**
 * `/site/...`: the PM's files under `board-site/` in the workbench, served as
 * bytes with a type fixed by the extension and a policy the PM cannot change.
 */
import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type Board, HOST, fixture, startBoard, write } from './harness.js';
import { SITE_CAP } from './workbench.js';

const SITE_CSP =
  "default-src 'none'; style-src 'self'; img-src 'self'; script-src 'none'; form-action 'none'; base-uri 'none'; " +
  "frame-ancestors 'self'";

let root: string;
let workbench: string;
let site: string;
let outside: string;
let board: Board;

beforeEach(async () => {
  let exports: string;
  ({ root, workbench, exports } = fixture());
  site = path.join(workbench, 'board-site');
  outside = path.join(root, 'outside');
  write(path.join(outside, 'index.html'), 'outside page');
  write(path.join(outside, 'a.css'), 'outside css');
  board = await startBoard({ workbench, exports });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await board.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const get = (rawPath: string) => board.send('GET', rawPath);

describe('site route', () => {
  it('serves each allowed extension as bytes with its type and the fixed policy, whatever the file says', async () => {
    const page =
      '<!doctype html><meta http-equiv="Content-Security-Policy" content="script-src *"><script>x()</script>';
    write(path.join(site, 'index.html'), page);
    write(path.join(site, 'css', 'board.css'), 'p { color: red }');
    write(path.join(site, 'img', 'a.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    write(path.join(site, 'img', 'b.webp'), 'RIFF');
    const types = {
      '/site/index.html': 'text/html; charset=utf-8',
      '/site/css/board.css': 'text/css; charset=utf-8',
      '/site/img/a.png': 'image/png',
      '/site/img/b.webp': 'image/webp',
    };
    for (const [rawPath, type] of Object.entries(types)) {
      const reply = await get(rawPath);
      expect(reply.status, rawPath).toBe(200);
      expect(reply.headers['content-type'], rawPath).toBe(type);
      expect(reply.headers['content-security-policy'], rawPath).toBe(SITE_CSP);
      expect(reply.headers['referrer-policy'], rawPath).toBe('no-referrer');
    }
    expect((await get('/site/index.html')).body).toBe(page);
  });

  it('answers 404 to any other extension, and serves the same file named .html', async () => {
    for (const name of ['font.woff2', 'icon.svg', 'app.js', 'data.json', 'notes.md', 'README', 'x.constructor']) {
      write(path.join(site, name), 'bytes');
      const reply = await get(`/site/${name}`);
      expect(reply.status, name).toBe(404);
      expect(reply.body, name).not.toContain('bytes');
    }
    fs.renameSync(path.join(site, 'app.js'), path.join(site, 'app.html'));
    expect((await get('/site/app.html')).body).toBe('bytes');
  });

  it('takes GET only', async () => {
    write(path.join(site, 'index.html'), 'page');
    for (const method of ['POST', 'PUT', 'DELETE', 'HEAD', 'OPTIONS']) {
      const reply = await board.send(method, '/site/index.html', { host: HOST });
      expect(reply.status, method).toBe(405);
    }
  });

  it('never follows a link: board-site, a folder in it, or a file', async () => {
    fs.symlinkSync(outside, site);
    expect((await get('/site/index.html')).status).toBe(404);

    fs.unlinkSync(site);
    write(path.join(site, 'index.html'), 'inside page');
    fs.symlinkSync(outside, path.join(site, 'css'));
    fs.symlinkSync(path.join(outside, 'index.html'), path.join(site, 'linked.html'));
    fs.mkdirSync(path.join(site, 'folder.html'));
    for (const rawPath of ['/site/css/a.css', '/site/linked.html', '/site/folder.html']) {
      const reply = await get(rawPath);
      expect(reply.status, rawPath).toBe(404);
      expect(reply.body, rawPath).not.toContain('outside');
    }
    // Control: the same files in real folders are served.
    fs.unlinkSync(path.join(site, 'css'));
    write(path.join(site, 'css', 'a.css'), 'inside css');
    expect((await get('/site/index.html')).body).toBe('inside page');
    expect((await get('/site/css/a.css')).body).toBe('inside css');
  });

  it('refuses raw paths that climb, encode, double a slash or name a dot entry', async () => {
    write(path.join(site, 'index.html'), 'page');
    write(path.join(site, '.hidden.html'), 'hidden');
    write(path.join(workbench, 'secret.html'), 'secret');
    for (const rawPath of [
      '/site/../secret.html',
      '/site/%2e%2e/secret.html',
      '/site/sub%2findex.html',
      '/site//index.html',
      '//site/index.html',
      '/site/.hidden.html',
      '/site/./index.html',
      '/site/index.html?x=1',
    ]) {
      expect((await get(rawPath)).status, rawPath).toBe(404);
    }
  });

  it('sends only the bytes a read returned, with no padding', async () => {
    const page = `<p>${'x'.repeat(1000)}</p>`;
    write(path.join(site, 'index.html'), page);
    // A file rewritten by the PM between the size check and the read comes up short.
    const real = fs.readSync;
    const short = (fd: number, buffer: Buffer, offset: number, length: number, position: number) =>
      real(fd, buffer, offset, length / 2, position);
    vi.spyOn(fs, 'readSync').mockImplementationOnce(short as typeof fs.readSync);
    expect((await get('/site/index.html')).body).toBe(page.slice(0, page.length / 2));
  });

  it('serves a file at the size cap and refuses one a byte over', async () => {
    write(path.join(site, 'at.png'), Buffer.alloc(SITE_CAP));
    write(path.join(site, 'over.png'), Buffer.alloc(SITE_CAP + 1));
    expect((await get('/site/at.png')).status).toBe(200);
    const over = await get('/site/over.png');
    expect(over.status).toBe(404);
    expect(over.body).toBe('not found\n');
    expect(JSON.parse(board.log.at(-1)!).error).toContain(`over ${SITE_CAP} bytes`);
  });
});
