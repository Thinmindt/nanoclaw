/**
 * The board's HTTP layer: one listener on 127.0.0.1, reached only through
 * Tailscale Serve. Read-only: it has no route that writes anything.
 */
import fs from 'node:fs';
import http from 'node:http';

import { placeItems, renderBoard } from './board.js';
import { readItemFiles } from './workbench.js';

export interface BoardConfig {
  /** The one Host header served: the tailnet name with Serve's port, `<name>:<port>`. */
  host: string;
  /** The workbench folder the item files are read from. */
  workbench: string;
  /** The owner's name, for the two "Waiting on" columns. */
  ownerName: string;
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
  return { host: setting('BOARD_HOST'), workbench: setting('BOARD_WORKBENCH'), ownerName: setting('BOARD_OWNER') };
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

const css = fs.readFileSync(new URL('./board.css', import.meta.url));

type Route = (config: BoardConfig) => { type: string; body: string | Buffer };

/** This listener's routes, matched on the raw request path. Anything else is 404. */
const ROUTES = new Map<string, Route>([
  [
    '/',
    (config) => ({
      type: 'text/html; charset=utf-8',
      body: renderBoard(placeItems(readItemFiles(config.workbench), new Date()), config.ownerName),
    }),
  ],
  ['/board.css', () => ({ type: 'text/css; charset=utf-8', body: css })],
]);

/** The line the server logs once it listens; deploy.sh reads the commit from its end. */
export function startLine(port: number, host: string, commit: string): string {
  return `workbench-board: listening on 127.0.0.1:${port} for ${host}, commit ${commit}`;
}

function respond(res: http.ServerResponse, status: number, type: string, body: string | Buffer): void {
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type });
  res.end(body);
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
