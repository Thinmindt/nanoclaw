/** The filter between a real client socket and a fake gateway that records what reaches it. */
import { spawn, type ChildProcess } from 'node:child_process';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFilter } from './filter.js';

const TOKEN = 'aoc_secret';
const ENCODED = Buffer.from(`x:${TOKEN}`).toString('base64');
const LOGIN = `Proxy-Authorization: Basic ${ENCODED}`;
const HOSTS = [
  'listed.example',
  'refusing.example',
  'resetting.example',
  'slow.example',
  'breaking.example',
  'truncating.example',
  'closing.example',
  'denying.example',
  'upgrading.example',
];

const eventually = (check: () => void | Promise<void>) => vi.waitFor(check, { timeout: 2000, interval: 10 });
/** A child process starts slower than a socket, above all in a full run. */
const started = (check: () => void) => vi.waitFor(check, { timeout: 20_000, interval: 20 });
const portOf = (server: net.Server) => (server.address() as AddressInfo).port;
const listen = (server: net.Server) =>
  new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve(portOf(server))));

const REFUSAL_HEADERS = 'X-Gateway: one\r\nX-Gateway: caf\xe9\r\nContent-Length: 4\r\n';

// ── The fake gateway: what it does depends on the host asked for ──

const gateway = http.createServer();
const reached: { method?: string; address?: string; login?: string }[] = [];
const openSockets = new Set<net.Socket>();
let connections = 0;
let afterRefusal = '';

gateway.on('connection', (socket) => {
  connections += 1;
  openSockets.add(socket);
  socket.on('error', () => {});
  socket.on('close', () => openSockets.delete(socket));
});

function record(req: http.IncomingMessage): string {
  const at = req.rawHeaders.indexOf('Proxy-Authorization');
  reached.push({ method: req.method, address: req.url, login: req.rawHeaders[at + 1] });
  return /[a-z]+(?=\.example)/i.exec(req.url!)![0].toLowerCase();
}

gateway.on('connect', (req, socket) => {
  const host = record(req);
  if (host === 'resetting') return (socket as net.Socket).resetAndDestroy();
  socket.on('end', () => socket.end(host === 'refusing' ? '' : 'bye'));
  if (host === 'refusing') {
    socket.write(`HTTP/1.1 407 Who Is This\r\n${REFUSAL_HEADERS}\r\nbody`, 'latin1');
    socket.on('data', (bytes) => (afterRefusal += bytes));
    return;
  }
  const open = () => {
    socket.write('HTTP/1.1 200 OK\r\n\r\nhello ');
    if (host === 'breaking') return setTimeout(() => (socket as net.Socket).resetAndDestroy(), 50);
    if (host === 'closing') return socket.end();
    socket.on('data', (bytes) => socket.write(`<${bytes}>`));
  };
  setTimeout(open, host === 'slow' ? 100 : 0);
});

gateway.on('request', (req: http.IncomingMessage, res: http.ServerResponse) => {
  const host = record(req);
  if (host === 'slow') return;
  if (host === 'resetting') return req.socket.resetAndDestroy();
  if (host === 'refusing') {
    req.socket.write(`HTTP/1.1 403 Not You\r\nTrailer: X-Sum\r\n${REFUSAL_HEADERS}\r\nbody`, 'latin1');
    return;
  }
  if (host === 'denying') {
    req.socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
    return setTimeout(() => req.resume(), 50); // or this socket would not close
  }
  if (host === 'upgrading') {
    return req.socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n');
  }
  if (host === 'breaking' || host === 'truncating') {
    res.writeHead(200, { 'Content-Length': 100 }).write('partial');
    return setTimeout(() => (host === 'breaking' ? req.socket.resetAndDestroy() : req.socket.end()), 50);
  }
  let body = '';
  req.on('data', (bytes) => (body += bytes)).on('end', () => res.end(`got ${body || 'nothing'}`));
});

// ── The client ──

const clients: net.Socket[] = [];

function connect(port: number, sent: string) {
  const socket = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true });
  clients.push(socket);
  const client = { socket, received: '', ended: false };
  socket.on('data', (bytes) => (client.received += bytes.toString('latin1')));
  socket.on('error', () => {});
  socket.on('end', () => (client.ended = true));
  socket.on('close', () => (client.ended = true));
  socket.write(sent);
  return client;
}

const request = (line: string, ...headers: string[]) =>
  `${[`${line} HTTP/1.1`, 'Host: h', ...headers].join('\r\n')}\r\n\r\n`;

let filters: http.Server[] = [];
async function filter({
  watching = false,
  gatewayHost = '127.0.0.1',
  gatewayPort = portOf(gateway),
  hosts = HOSTS,
} = {}) {
  const server = createFilter({
    seat: 'ag-pm',
    hosts: new Set(hosts),
    watching,
    gateway: { host: gatewayHost, port: gatewayPort },
  });
  filters.push(server);
  return listen(server);
}

beforeAll(() => listen(gateway));
afterAll(() => gateway.close());
beforeEach(() => {
  reached.length = 0;
  connections = 0;
  afterRefusal = '';
});
// Whatever a test did, no socket stays open once its clients are gone: neither to the gateway nor in the filter.
afterEach(async () => {
  for (const socket of clients.splice(0)) socket.end();
  const held = filters;
  filters = [];
  await eventually(async () => {
    expect(openSockets.size).toBe(0);
    for (const server of held) {
      const count = await new Promise((resolve) => server.getConnections((_, n) => resolve(n)));
      expect(count).toBe(0);
    }
  });
  for (const server of held) server.close();
});

describe('a listed host', () => {
  it.each([
    ['CONNECT', 'Listed.example:443'],
    ['GET', 'http://Listed.example/a%20b?c=%65'],
    ['GET', 'https://Listed.example/a'],
  ])('%s %s reaches the gateway with its address and login unchanged', async (method, address) => {
    const client = connect(await filter(), request(`${method} ${address}`, LOGIN));
    await eventually(() => expect(client.received).toMatch(/^HTTP\/1\.1 200 OK\r\n/));
    expect(reached).toEqual([{ method, address, login: `Basic ${ENCODED}` }]);
  });

  it('carries a request body', async () => {
    const client = connect(
      await filter(),
      request('POST http://listed.example/', LOGIN, 'Content-Length: 4', 'Trailer: X-Sum') + 'data',
    );
    await eventually(() => expect(client.received).toContain('got data'));
  });
});

describe('a refusal', () => {
  it.each([
    ['CONNECT unlisted.example:443', [LOGIN], '403 Forbidden'],
    ['GET http://unlisted.example/', [LOGIN], '403 Forbidden'],
    ['CONNECT listed.example:443', [], '407 Proxy Authentication Required'],
    ['GET http://listed.example/', [], '407 Proxy Authentication Required'],
    ['CONNECT listed.example:443', [LOGIN, LOGIN], '407 Proxy Authentication Required'],
    ['GET /', [LOGIN], '400 Bad Request'],
  ])('%s with %j gets %s, and the gateway sees no connection', async (line, headers, status) => {
    const client = connect(await filter(), request(line, ...headers));
    await eventually(() => expect(client.received).toMatch(/\r\n\r\n$/));
    expect(client.received).toContain(`HTTP/1.1 ${status}\r\n`);
    expect(client.received.includes('Proxy-Authenticate: Basic ')).toBe(status.startsWith('407'));
    expect(connections).toBe(0);
  });
});

it.each(['CONNECT localhost:PORT', 'GET http://localhost:PORT/'])(
  'with the gateway down at both its addresses, %s gets 502, the log says why, and the host itself is never dialed',
  async (line) => {
    let dialed = 0;
    const host = net.createServer(() => (dialed += 1));
    const unused = net.createServer();
    const gatewayPort = await listen(unused);
    await new Promise((resolve) => unused.close(resolve));
    // Watching, so that a host on a port a test can open gets past the list.
    const port = await filter({ watching: true, hosts: ['localhost'], gatewayHost: 'gateway.example', gatewayPort });
    vi.spyOn(dns, 'lookup').mockImplementation(((
      _host: string,
      _options: object,
      done: (...found: unknown[]) => void,
    ) =>
      done(null, [
        { address: '127.0.0.1', family: 4 },
        { address: '::1', family: 6 },
      ])) as typeof dns.lookup);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    const client = connect(port, request(line.replace('PORT', String(await listen(host))), LOGIN));
    await eventually(() => expect(client.received).toMatch(/^HTTP\/1\.1 502 Bad Gateway\r\n/));
    expect(dialed).toBe(0);
    expect(log).toHaveBeenLastCalledWith('host-list-filter: seat ag-pm: the gateway connection failed: ECONNREFUSED');
    host.close();
    vi.restoreAllMocks();
  },
);

describe('connections', () => {
  it('judges each request on a kept-open connection', async () => {
    const client = connect(await filter(), request('GET http://listed.example/', LOGIN, 'Connection: keep-alive'));
    await eventually(() => expect(client.received).toContain('got nothing'));
    client.socket.write(request('GET http://unlisted.example/', LOGIN));
    await eventually(() => expect(client.received).toContain('403 Forbidden'));
    expect(reached).toHaveLength(1);
  });

  it('carries a tunnel both ways, bytes sent right behind the CONNECT included, and lets the client finish', async () => {
    const client = connect(await filter(), request('CONNECT listed.example:443', LOGIN) + 'early');
    await eventually(() => expect(client.received).toBe('HTTP/1.1 200 OK\r\n\r\nhello <early>'));
    client.socket.end('late');
    await eventually(() => expect(client.received).toMatch(/hello <early><late>bye$/));
  });

  it('lets the gateway finish a tunnel first, and the client say a last word', async () => {
    const client = connect(await filter(), request('CONNECT closing.example:443', LOGIN));
    await eventually(() => expect(client.ended).toBe(true));
    client.socket.end('more');
  });

  it.each([
    ['502 Bad Gateway', 'resetting.example'],
    ['403 Forbidden', 'denying.example'],
  ])('gets a %s through to a client that first sends its whole body', async (status, host) => {
    const size = 30_000_000;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const client = connect(await filter(), request(`POST http://${host}/`, LOGIN, `Content-Length: ${size}`));
    client.socket.pause();
    client.socket.write(Buffer.alloc(size), () => client.socket.resume());
    await eventually(() => expect(client.received).toContain(status));
    vi.restoreAllMocks();
  });

  it('answers 502 when the gateway switches protocols', async () => {
    const client = connect(
      await filter(),
      request('GET http://upgrading.example/', LOGIN, 'Connection: Upgrade', 'Upgrade: x'),
    );
    await eventually(() => expect(client.received).toContain('502 Bad Gateway'));
  });

  it('logs nothing when it is the client that leaves', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const port = await filter();
    for (const line of ['CONNECT slow.example:443', 'GET http://slow.example/']) {
      const client = connect(port, request(line, LOGIN));
      await eventually(() => expect(openSockets.size).toBe(1));
      client.socket.resetAndDestroy();
      await eventually(() => expect(openSockets.size).toBe(0));
    }
    expect(log).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('closes on an answer the gateway cuts short, so that it does not hang', async () => {
    const client = connect(await filter(), request('GET http://truncating.example/', LOGIN));
    await eventually(() => expect(client.ended).toBe(true));
    expect(client.received).toMatch(/partial$/);
  });

  it('closes a refused CONNECT whose client sends more', async () => {
    const client = connect(await filter(), request('CONNECT unlisted.example:443', LOGIN));
    await eventually(() => expect(client.ended).toBe(true));
    client.socket.end('more');
  });

  it("passes the gateway's own refusal of a CONNECT back unchanged, and nothing more to the gateway", async () => {
    const client = connect(await filter(), request('CONNECT refusing.example:443', LOGIN));
    const answer = `HTTP/1.1 407 Who Is This\r\n${REFUSAL_HEADERS}\r\nbody`;
    await eventually(() => expect(client.received).toBe(answer));
    client.socket.end(request('CONNECT unlisted.example:443', LOGIN));
    await eventually(() => expect(openSockets.size).toBe(0));
    expect(afterRefusal).toBe('');
  });

  it("passes the gateway's own refusal of a full address back unchanged", async () => {
    const client = connect(await filter(), request('GET http://refusing.example/', LOGIN));
    await eventually(() => expect(client.received).toMatch(/\r\n\r\nbody$/));
    expect(client.received.startsWith(`HTTP/1.1 403 Not You\r\n${REFUSAL_HEADERS}`)).toBe(true);
    expect(client.received).not.toContain('Date:');
  });
});

describe('the program', { timeout: 60_000 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-list-filter-'));
  const listsFile = path.join(dir, 'lists.json');
  const children: ChildProcess[] = [];

  function start(seat: string, file: string, ...options: string[]) {
    const args = [
      '--import',
      'tsx',
      path.join(import.meta.dirname, 'main.ts'),
      seat,
      file,
      '127.0.0.1',
      String(portOf(gateway)),
      '0',
    ];
    const child = spawn(process.execPath, [...args, ...options]);
    children.push(child);
    const program = { child, output: '', port: 0 };
    const collect = (bytes: Buffer) => {
      program.output += bytes;
      program.port = Number(/, on port (\d+)/.exec(program.output)?.[1]);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    return program;
  }

  beforeAll(() => {
    fs.writeFileSync(listsFile, JSON.stringify({ seats: { 'ag-pm': HOSTS } }));
    fs.writeFileSync(path.join(dir, 'bad.json'), JSON.stringify({ seats: { 'ag-pm': [...HOSTS, '*.example'] } }));
  });
  afterAll(() => {
    for (const child of children) child.kill();
    fs.rmSync(dir, { recursive: true });
  });

  it.each([
    ['a bad entry', 'ag-pm', 'bad.json', 'seat "ag-pm": "*.example" is not an exact host name'],
    ['no lists file', 'ag-pm', 'missing.json', 'seat "ag-pm" did not start: ENOENT'],
    ['a seat not in the file', 'ag-new', 'lists.json', 'seat "ag-new" is not in the lists file'],
  ])('does not start with %s, and says why', async (_, seat, file, error) => {
    const program = start(seat, path.join(dir, file));
    await started(() => expect(program.output).toContain(error));
    await started(() => expect(program.child.exitCode).toBe(1));
    expect(program.port).toBeNaN();
  });

  it('watching passes an unlisted host, with one log line naming the seat and the host, never the login', async () => {
    const program = start('ag-pm', listsFile, '--watch');
    await started(() => expect(program.port).toBeGreaterThan(0));
    for (const host of ['listed.example', 'unlisted.example']) {
      const client = connect(program.port, request(`CONNECT ${host}:443`, LOGIN));
      await eventually(() => expect(client.received).toContain('200 OK'));
    }
    await eventually(() =>
      expect(program.output).toBe(
        `host-list-filter: seat ag-pm, on port ${program.port}\n` +
          'host-list-filter: seat ag-pm passed to unlisted host unlisted.example:443\n',
      ),
    );
  });

  it('outlives a reset from either side, before, during and after an answer', async () => {
    const program = start('ag-pm', listsFile);
    await started(() => expect(program.port).toBeGreaterThan(0));

    const unfinished = `${request('POST http://HOST/', LOGIN, 'Content-Length: 1000')}some of it`;
    for (const sent of [request('CONNECT HOST:443', LOGIN), request('GET http://HOST/', LOGIN), unfinished]) {
      const send = (host: string) => connect(program.port, sent.replace('HOST', host));

      const unanswered = send('resetting.example');
      await eventually(() => expect(unanswered.received).toContain('502 Bad Gateway'));

      const brokenOff = send('breaking.example');
      await eventually(() => expect(brokenOff.ended).toBe(true));
      expect(brokenOff.received).toContain('200 OK');

      const gone = send('slow.example');
      await eventually(() => expect(reached.at(-1)?.address).toContain('slow.example'));
      gone.socket.resetAndDestroy();
      await eventually(() => expect(openSockets.size).toBe(0));
    }
    const midTunnel = connect(program.port, request('CONNECT listed.example:443', LOGIN));
    await eventually(() => expect(midTunnel.received).toContain('hello'));
    midTunnel.socket.resetAndDestroy();
    await eventually(() => expect(openSockets.size).toBe(0));

    const after = connect(program.port, request('CONNECT listed.example:443', LOGIN));
    await eventually(() => expect(after.received).toContain('200 OK'));
    const unlisted = connect(program.port, request('CONNECT unlisted.example:443', LOGIN));
    await eventually(() => expect(unlisted.received).toContain('403 Forbidden'));
    expect(program.child.exitCode).toBeNull();
  });
});
