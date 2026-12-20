/**
 * The board's HTTP layer: one listener on 127.0.0.1, reached only through
 * Tailscale Serve. The board is read-only; the plant page's tap is the one
 * write, and every POST passes the write guard before its route.
 */
import fs from 'node:fs';
import http from 'node:http';

import { placeItems, renderBoard } from './board.js';
import { readPlantStatus, recordTap } from './plant-share.js';
import { renderPlants } from './plants.js';
import { readItemFiles } from './workbench.js';

export interface BoardConfig {
  /** The one Host header served: the tailnet name with Serve's port, `<name>:<port>`. */
  host: string;
  /** The workbench folder the item files are read from. */
  workbench: string;
  /** The owner's name, for the two "Waiting on" columns. */
  ownerName: string;
  /** The owner's Tailscale login: the only `Tailscale-User-Login` a write is taken from. */
  login: string;
  /** A folder no seat can write, holding `agent-share/plants/`. */
  plantsAnchor: string;
  log?: (line: string) => void;
}

/**
 * The settings from the environment (the unit's git-ignored EnvironmentFile; README.md).
 * Each is required: with no BOARD_HOST, a request with no Host header would match.
 */
export function readSettings(env: NodeJS.ProcessEnv): BoardConfig {
  const setting = (name: string): string => {
    const value = env[name];
    if (!value) throw new Error(`workbench-board: ${name} is not set (see tools/workbench-board/README.md)`);
    return value;
  };
  return {
    host: setting('BOARD_HOST'),
    workbench: setting('BOARD_WORKBENCH'),
    ownerName: setting('BOARD_OWNER'),
    login: setting('BOARD_LOGIN'),
    plantsAnchor: setting('BOARD_PLANTS_ANCHOR'),
  };
}

/** On every response, whatever its status. No route sets a cookie. */
const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; " +
    "form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

/** A write's body is one small JSON object. */
export const BODY_CAP = 256;

/**
 * Whether a POST may reach its route. Serve replaces any identity header a
 * client sends with the sender's tailnet login, so through Serve the login
 * refuses everyone but the owner. A program that connects to the loopback
 * port directly can send any header; the bind and the seats' network keep it
 * out. The Origin and the content type stop a page elsewhere from posting
 * through the owner's browser.
 */
export function writeRefusal(
  headers: http.IncomingHttpHeaders,
  config: Pick<BoardConfig, 'host' | 'login'>,
): { status: number; error: string } | null {
  if (headers.origin !== `https://${config.host}`) return { status: 403, error: 'wrong origin' };
  if (headers['tailscale-user-login'] !== config.login) return { status: 403, error: "not the owner's login" };
  if (headers['content-type'] !== 'application/json') return { status: 415, error: 'not application/json' };
  if (headers['content-length'] === undefined) return { status: 411, error: 'no Content-Length' };
  if (Number(headers['content-length']) > BODY_CAP) return { status: 413, error: 'body too large' };
  return null;
}

const css = fs.readFileSync(new URL('./board.css', import.meta.url));
const plantsScript = fs.readFileSync(new URL('./plant-taps.js', import.meta.url));

type Route = (config: BoardConfig) => { type: string; body: string | Buffer };

/** This listener's read routes, matched on the raw request path. Anything else is 404. */
const ROUTES = new Map<string, Route>([
  [
    '/',
    (config) => ({
      type: 'text/html; charset=utf-8',
      body: renderBoard(placeItems(readItemFiles(config.workbench), new Date()), config.ownerName),
    }),
  ],
  ['/board.css', () => ({ type: 'text/css; charset=utf-8', body: css })],
  [
    '/plants',
    (config) => ({ type: 'text/html; charset=utf-8', body: renderPlants(readPlantStatus(config.plantsAnchor)) }),
  ],
  ['/plant-taps.js', () => ({ type: 'text/javascript; charset=utf-8', body: plantsScript })],
]);

type WriteRoute = (config: BoardConfig, body: string) => { status: number; reply: object };

/** This listener's write routes. Each is reached only past writeRefusal. */
const WRITE_ROUTES = new Map<string, WriteRoute>([
  ['/plants/tap', (config, body) => recordTap(config.plantsAnchor, body, new Date())],
]);

/** The line the server logs once it listens; deploy.sh reads the commit from its end. */
export function startLine(port: number, host: string, commit: string): string {
  return `workbench-board: listening on 127.0.0.1:${port} for ${host}, commit ${commit}`;
}

function respond(res: http.ServerResponse, status: number, type: string, body: string | Buffer): void {
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type });
  res.end(body);
}

function respondJson(res: http.ServerResponse, status: number, reply: object): void {
  respond(res, status, 'application/json', JSON.stringify(reply));
}

export function createBoardServer(config: BoardConfig): http.Server {
  const log = config.log ?? ((line: string) => console.log(line));
  return http.createServer((req, res) => {
    // One line per request, from the headers only; JSON keeps a header's newline from forging a line.
    let error: string | undefined;
    res.on('finish', () =>
      log(
        JSON.stringify({
          method: req.method,
          url: req.url,
          status: res.statusCode,
          host: req.headers.host,
          origin: req.headers.origin,
          login: req.headers['tailscale-user-login'],
          forwardedFor: req.headers['x-forwarded-for'],
          error,
        }),
      ),
    );
    if (req.headers.host !== config.host) return respond(res, 421, 'text/plain; charset=utf-8', 'wrong host\n');
    // No cross-origin request is ever answered, so no preflight either.
    if (req.method === 'OPTIONS') return respond(res, 405, 'text/plain; charset=utf-8', 'no OPTIONS\n');
    if (req.method === 'POST') {
      const refusal = writeRefusal(req.headers, config);
      if (refusal) return respondJson(res, refusal.status, { error: refusal.error });
      const write = WRITE_ROUTES.get(req.url ?? '');
      if (!write) return respondJson(res, 404, { error: 'not found' });
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        try {
          const { status, reply } = write(config, Buffer.concat(chunks).toString('utf8'));
          respondJson(res, status, reply);
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
          respondJson(res, 500, { error: 'not recorded' });
        }
      });
      return;
    }
    const route = ROUTES.get(req.url ?? '');
    if (!route) return respond(res, 404, 'text/plain; charset=utf-8', 'not found\n');
    let page: ReturnType<Route>;
    try {
      page = route(config);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      return respond(res, 500, 'text/plain; charset=utf-8', 'board unavailable\n');
    }
    respond(res, 200, page.type, page.body);
  });
}
