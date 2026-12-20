import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { type BoardConfig, createBoardServer, readSettings } from './server.js';

const HOST = 'board.example.ts.net:8443';

let root: string;
let workbench: string;
let outside: string;

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'board-'));
  workbench = path.join(root, 'workbench');
  outside = path.join(root, 'outside');
  const items = path.join(workbench, 'projects', 'alpha', 'items');
  write(path.join(items, 'alpha-1.md'), '---\nstate: Gap\npriority: P1\nsize: S\n---\n\n# Inside item\n');
  write(path.join(items, 'notes.txt'), 'not an item');
  write(path.join(outside, 'items', 'secret.md'), '---\nstate: Gap\npriority: P1\nsize: S\n---\n\n# Outside item\n');
  // A seat could plant links in the workbench; none may lead the reader out of it.
  fs.symlinkSync(path.join(outside, 'items', 'secret.md'), path.join(items, 'linked.md'));
  fs.symlinkSync(outside, path.join(workbench, 'projects', 'linked-project'));
  write(path.join(workbench, 'projects', 'README.md'), 'a file among the projects');
  fs.mkdirSync(path.join(workbench, 'projects', 'no-items-yet'));
  // Entries the reader refuses: each goes to the strip, and the rest of the board still shows.
  fs.mkdirSync(path.join(workbench, 'projects', 'gamma'));
  fs.symlinkSync(path.join(outside, 'items'), path.join(workbench, 'projects', 'gamma', 'items'));
  write(path.join(workbench, 'projects', 'delta', 'items'), 'a file where the items folder should be');
  fs.mkdirSync(path.join(workbench, 'projects', 'back\\slash'));
  write(path.join(items, 'odd\\name.md'), '---\nstate: Gap\npriority: P1\nsize: S\n---\n\n# Odd name\n');
  // A parent named like the unreadable project folder: no listed item has that name.
  write(
    path.join(items, 'child-of-folder.md'),
    '---\nstate: Gap\npriority: P1\nsize: S\nparent: back\\slash\n---\n\n# Child of a folder\n',
  );
});

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** Sends the path exactly as given, with no URL normalization. */
async function request(
  config: Partial<BoardConfig>,
  rawPath: string,
  headers: Record<string, string> = { host: HOST },
  method = 'GET',
  body?: string,
): Promise<{ reply: Reply; log: string[] }> {
  const log: string[] = [];
  const server = createBoardServer({
    host: HOST,
    workbench,
    ownerName: 'the owner',
    login: 'owner@example.com',
    plantsAnchor: root,
    log: (line) => log.push(line),
    ...config,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const reply = await new Promise<Reply>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: rawPath, method, headers }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (text += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
      });
      req.on('error', reject);
      req.end(body);
    });
    return { reply, log };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('workbench board server', () => {
  it('serves the board for the exact tailnet Host, read from real item files inside the workbench only', async () => {
    const { reply } = await request({}, '/');
    expect(reply.status).toBe(200);
    expect(reply.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(reply.body).toContain('Inside item');
    expect(reply.body).not.toContain('Outside item');
    expect(reply.body).not.toContain('linked');
    expect(reply.body).not.toContain('notes.txt');
  });

  // The test above reads the same fixtures, so the rest of the board still shows beside these.
  it('sends an entry it cannot read to the strip', async () => {
    const { reply } = await request({}, '/');
    // A parent named like an unreadable folder finds no listed item.
    expect(reply.body).toContain('<li>child-of-folder.md: parent matches no listed item</li>');
    const strip = [...reply.body.matchAll(/<li>(.*?):/g)].map((match) => match[1]);
    expect(strip.sort()).toEqual(['back\\slash/', 'child-of-folder.md', 'delta/', 'gamma/', 'odd\\name.md']);
    // The strip says why, so the operator knows what to fix.
    expect(reply.body).toContain('<li>gamma/: could not be read: refusing &#39;items&#39;: not a real directory</li>');
  });

  it('refuses to start without each of its five settings', () => {
    const env = {
      BOARD_HOST: HOST,
      BOARD_WORKBENCH: '/wb',
      BOARD_OWNER: 'the owner',
      BOARD_LOGIN: 'owner@example.com',
      BOARD_PLANTS_ANCHOR: '/home/user',
    };
    expect(readSettings(env)).toEqual({
      host: HOST,
      workbench: '/wb',
      ownerName: 'the owner',
      login: 'owner@example.com',
      plantsAnchor: '/home/user',
    });
    for (const name of Object.keys(env)) {
      expect(() => readSettings({ ...env, [name]: '' }), name).toThrow(`${name} is not set`);
    }
  });

  it('refuses any other Host, the bare name without the port included', async () => {
    for (const host of ['board.example.ts.net', '127.0.0.1:8792', 'evil.example:8443']) {
      const { reply } = await request({}, '/', { host });
      expect(reply.status, host).toBe(421);
    }
  });

  it('answers 404 to every path but its own two, raw traversal paths included', async () => {
    for (const rawPath of ['/..', '/%2e%2e/', '/projects%2falpha', '//etc/passwd']) {
      const { reply } = await request({}, rawPath);
      expect(reply.status, rawPath).toBe(404);
    }
    const { reply } = await request({}, '/board.css');
    expect(reply.status).toBe(200);
    expect(reply.headers['content-type']).toBe('text/css; charset=utf-8');
  });

  it("answers 500 when the workbench cannot be read, with the reason in the request's one log line", async () => {
    const { reply, log } = await request({ workbench: path.join(root, 'missing') }, '/');
    expect(reply.status).toBe(500);
    expect(log).toHaveLength(1);
    expect(JSON.parse(log[0]).error).toContain('no projects folder');
  });

  it('puts the security headers on every response and never sets a cookie', async () => {
    const replies = await Promise.all([
      request({}, '/'),
      request({}, '/nothing'),
      request({}, '/', { host: 'other:1' }),
      request({ workbench: path.join(root, 'missing') }, '/'),
      request({}, '/plants/tap', { host: HOST }, 'POST', '{}'),
    ]);
    for (const { reply } of replies) {
      // The values as the criterion writes them, not the module's constant.
      expect(reply.headers).toMatchObject({
        'content-security-policy':
          "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; " +
          "form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'cache-control': 'no-store',
      });
      expect(reply.headers['set-cookie']).toBeUndefined();
    }
  });

  it('logs one line per request with the method, URL, status, Host, Origin, login and forwarded-for, and nothing from the body', async () => {
    const { log } = await request(
      {},
      '/',
      {
        host: HOST,
        origin: 'https://board.example.ts.net:8443',
        'tailscale-user-login': 'someone@example.com',
        'x-forwarded-for': '100.64.0.7',
        'content-type': 'text/plain',
      },
      'POST',
      'body-text-never-logged',
    );
    expect(log).toHaveLength(1);
    expect(JSON.parse(log[0])).toEqual({
      method: 'POST',
      url: '/',
      status: 403,
      host: HOST,
      origin: 'https://board.example.ts.net:8443',
      login: 'someone@example.com',
      forwardedFor: '100.64.0.7',
    });
  });

  it('leaves the workbench exactly as it found it', async () => {
    const snapshot = () =>
      fs
        .readdirSync(workbench, { recursive: true, withFileTypes: true })
        .map((entry) => {
          const file = path.join(entry.parentPath, entry.name);
          const stat = fs.lstatSync(file);
          return `${file} ${stat.mode} ${stat.size} ${stat.mtimeMs}`;
        })
        .sort();
    const before = snapshot();
    await request({}, '/');
    await request({}, '/', { host: HOST }, 'POST', 'state: Done');
    expect(snapshot()).toEqual(before);
  });
});
