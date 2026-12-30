/**
 * The tests' board: one real server on an ephemeral loopback port, a clock the
 * test sets, and requests sent with their raw paths (no URL normalization).
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { type BoardConfig, createBoardServer } from './server.js';

export const HOST = 'board.example.ts.net:8444';
export const LOGIN = 'owner@example.com';
/** Particle Life's page: the board's name with another port, so another origin. */
export const PARTICLE_LIFE_HOST = 'board.example.ts.net:10000';

export interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export function write(file: string, text: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

export function item(state: string, title: string): string {
  return `---\nstate: ${state}\npriority: P1\nsize: S\n---\n\n# ${title}\n\nBody.\n`;
}

/** A fresh folder holding `workbench/` (one item, alpha-1, In progress) and an empty `exports/`. */
export function fixture(): { root: string; workbench: string; exports: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'board-'));
  const workbench = path.join(root, 'workbench');
  const exports = path.join(root, 'exports');
  write(path.join(workbench, 'projects', 'alpha', 'items', 'alpha-1.md'), item('In progress', 'Inside item'));
  fs.mkdirSync(exports);
  return { root, workbench, exports };
}

/** One request to a loopback port. No reply, to any request, may set a cookie or allow another origin. */
export function send(
  port: number,
  method: string,
  rawPath: string,
  headers: Record<string, string>,
  body?: string,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: rawPath, method, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (text += chunk));
      res.on('end', () => {
        const banned = Object.keys(res.headers).filter((name) => /^(set-cookie|access-control-)/.test(name));
        if (banned.length) reject(new Error(`${method} ${rawPath} answered with ${banned.join(', ')}`));
        else resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

export interface Board {
  send(method: string, rawPath: string, headers?: Record<string, string>, body?: string): Promise<Reply>;
  log: string[];
  port: number;
  /** The server's clock, in milliseconds. */
  clock: { now: number };
  close(): Promise<void>;
}

export async function startBoard(
  config: Partial<BoardConfig> & Pick<BoardConfig, 'workbench' | 'exports'>,
): Promise<Board> {
  const log: string[] = [];
  const clock = { now: Date.parse('2026-12-20T17:00:00Z') };
  const server = createBoardServer({
    host: HOST,
    login: LOGIN,
    plantsAnchor: config.workbench,
    runningList: path.join(config.workbench, 'running.json'),
    log: (line) => log.push(line),
    now: () => clock.now,
    ...config,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    log,
    port,
    clock,
    send: (method, rawPath, headers = { host: HOST }, body) => send(port, method, rawPath, headers, body),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** What the confirm page's form sends from the owner's browser, through Serve. */
export const TAP = {
  host: HOST,
  origin: `https://${HOST}`,
  'sec-fetch-site': 'same-origin',
  'sec-fetch-user': '?1',
  'tailscale-user-login': LOGIN,
  'content-type': 'application/x-www-form-urlencoded',
};

export function tokenOf(page: string): string {
  const token = /name="token" value="([^"]+)"/.exec(page)?.[1];
  if (!token) throw new Error(`no token on the page: ${page}`);
  return token;
}

/** What the form sends with its box ticked. */
export const ticked = (token: string) => `token=${token}&tick=on`;

/** Opens the confirm page, waits the floor out, ticks the box and taps. */
export async function move(
  board: Board,
  id: string,
  to: string,
  headers: Record<string, string> = TAP,
): Promise<Reply> {
  const confirm = await board.send('GET', `/move?item=${id}&to=${encodeURIComponent(to)}`);
  board.clock.now += 1000;
  return board.send('POST', '/move', headers, ticked(tokenOf(confirm.body)));
}
