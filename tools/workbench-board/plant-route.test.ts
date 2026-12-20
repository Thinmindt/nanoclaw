/**
 * The plant page through the real server: the guard in front of its tap, and
 * its confinement to `agent-share/plants/` below the anchor.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createBoardServer } from './server.js';

const HOST = 'board.example.ts.net:8444';
const LOGIN = 'owner@example.com';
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
let log: string[];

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
  log = [];
});

afterEach(() => fs.rmSync(anchor, { recursive: true, force: true }));

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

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
    ownerName: 'the owner',
    login: LOGIN,
    plantsAnchor: anchor,
    log: (line) => log.push(line),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    return await new Promise<Reply>((resolve, reject) => {
      const sent = {
        ...headers,
        ...(body !== undefined && !chunked ? { 'content-length': `${Buffer.byteLength(body)}` } : {}),
      };
      const req = http.request({ host: '127.0.0.1', port, path: rawPath, method, headers: sent }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (text += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
      });
      req.on('error', reject);
      req.end(body);
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const inbox = () => fs.readFileSync(path.join(plants, 'inbox.jsonl'), 'utf8');
const tap = (headers: Record<string, string> = WRITE, body = TAP) => request('POST', '/plants/tap', headers, body);

describe('plant route', () => {
  it('shows the cards and its script, and a tap appends one line and says when', async () => {
    const page = await request('GET', '/plants', { host: HOST });
    expect(page.status).toBe(200);
    expect(page.body).toContain('<h3>Pothos</h3>');
    expect(page.body).toContain('<script src="/plant-taps.js" defer></script>');
    const script = await request('GET', '/plant-taps.js', { host: HOST });
    expect(script.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(script.body).toContain("fetch('/plants/tap'");

    const reply = await tap();
    expect(reply.status).toBe(200);
    const lines = inbox().split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(Object.keys(JSON.parse(lines[0]))).toEqual(['ts', 'plant', 'type', 'obs', 'src']);
    expect(JSON.parse(reply.body)).toEqual({ ts: JSON.parse(lines[0]).ts });
  });

  it('refuses a bad Origin with 403', async () => {
    expect((await tap({ ...WRITE, origin: 'https://evil.example' })).status).toBe(403);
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

  it('answers 500 with the reason in its log line when agent-share/plants is missing', async () => {
    fs.rmSync(plants, { recursive: true });
    expect((await tap()).status).toBe(500);
    expect(JSON.parse(log[0]).error).toBe(`no agent-share/plants folder below ${anchor}`);
  });

  it('refuses the tap and says so when inbox.jsonl does not exist, and does not create it', async () => {
    fs.rmSync(path.join(plants, 'inbox.jsonl'));
    const reply = await tap();
    expect(reply.status).toBe(409);
    expect(JSON.parse(reply.body).error).toBe('plants/inbox.jsonl does not exist, and this server never creates it');
    expect(fs.existsSync(path.join(plants, 'inbox.jsonl'))).toBe(false);
  });

  it('refuses status.json, inbox.jsonl or plants/ as a link, and a FIFO named inbox.jsonl', async () => {
    const plant = {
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
      'a FIFO named inbox.jsonl': () => {
        fs.rmSync(path.join(plants, 'inbox.jsonl'));
        execFileSync('mkfifo', [path.join(plants, 'inbox.jsonl')]);
      },
    };
    for (const [name, setUp] of Object.entries(plant)) {
      fs.rmSync(path.join(anchor, 'agent-share'), { recursive: true });
      fs.mkdirSync(plants, { recursive: true });
      fs.writeFileSync(path.join(plants, 'status.json'), STATUS);
      fs.writeFileSync(path.join(plants, 'inbox.jsonl'), '');
      setUp();
      expect((await tap()).status, name).toBe(500);
      expect(fs.readFileSync(path.join(elsewhere, 'inbox.jsonl'), 'utf8'), name).toBe('');
    }
    // The page reads status.json the same way.
    plant['status.json as a link']();
    expect((await request('GET', '/plants', { host: HOST })).status).toBe(500);
  });

  it('reads and writes nothing in agent-share but plants/status.json and plants/inbox.jsonl', async () => {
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
