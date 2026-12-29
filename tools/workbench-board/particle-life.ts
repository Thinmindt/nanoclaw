/**
 * Particle Life's listener: a page that agents write, so it gets a port of its
 * own, and with it an origin that can write nowhere on the board. GET only,
 * from an export of one commit that the host made (export-particle-life.sh).
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import { isSafeAttachmentName } from '../../src/attachment-safety.js';
import { readSiteFile } from './workbench.js';

export interface ParticleLifeConfig {
  /** The one Host header served: the tailnet name with this listener's own Serve port, `<name>:<port>`. */
  host: string;
  /** The folder the exports are in, which no agent can write; `current` in it is a link to the one to serve. */
  exports: string;
  log?: (line: string) => void;
}

/** On every response. Set here, so nothing in the export can loosen it. */
const HEADERS = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; form-action 'none'; " +
    "base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

const TEXT = 'text/plain; charset=utf-8';

/** The files served, by extension; any other is refused. */
const TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
]);

/** The answer to a request Node cannot parse, which never reaches the handler. */
const CLIENT_ERROR = [
  'HTTP/1.1 400 Bad Request',
  ...Object.entries(HEADERS).map(([name, value]) => `${name}: ${value}`),
  `Content-Type: ${TEXT}`,
  'Content-Length: 12',
  'Connection: close',
  '',
  'bad request\n',
].join('\r\n');

/** The names a raw request path asks for, split before each is decoded once. Throws on one that is not served. */
export function fileNames(rawPath: string): string[] {
  if (rawPath === '/') return ['index.html'];
  return rawPath
    .split('/')
    .slice(1)
    .map((segment) => {
      const name = decodeURIComponent(segment);
      if (name.startsWith('.') || !isSafeAttachmentName(name)) throw new Error('not a served name');
      return name;
    });
}

export function createParticleLifeServer(host: string, files: string, log: (line: string) => void): http.Server {
  const answer = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    let error: string | undefined;
    const respond = (status: number, type: string, body: string | Buffer): void => {
      res.writeHead(status, { ...HEADERS, 'Content-Type': type });
      res.end(body);
    };
    res.on('close', () =>
      log(
        JSON.stringify({
          listener: 'particle-life',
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
    if (req.headers.host !== host) return respond(421, TEXT, 'wrong host\n');
    if (req.method !== 'GET') return respond(405, TEXT, 'GET only\n');
    // The board runs in this process: whatever goes wrong here ends here.
    try {
      // The policy covers what this server sends. A service worker would answer later loads itself, with no policy,
      // and stay in the browser after its file is gone from the export.
      if (req.headers['service-worker']) throw new Error('no service workers');
      const names = fileNames(req.url ?? '');
      const type = TYPES.get(path.extname(names.at(-1) ?? ''));
      if (!type) throw new Error('not a served type');
      respond(200, type, readSiteFile(files, names));
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      respond(404, TEXT, 'not found\n');
    }
  };

  // Node answers a request with no Host, or with an unknown Expect, by itself and without the headers above.
  const server = http.createServer({ requireHostHeader: false }, answer);
  server.on('checkExpectation', answer);
  server.on('clientError', (_err, socket) => socket.end(CLIENT_ERROR));
  return server;
}

/**
 * Serves the export `current` names now, until the next start: a swap in
 * between changes nothing, so the commit logged here is the one served. With
 * no export, or its port taken, it logs why, and the board runs on.
 */
export function startParticleLife(config: ParticleLifeConfig, port: number): http.Server | null {
  const log = config.log ?? ((line: string) => console.log(line));
  const notServed = (err: unknown): void =>
    log(`particle-life: not served: ${err instanceof Error ? err.message : String(err)}`);
  let folder: string;
  let commit: string;
  try {
    folder = fs.realpathSync(path.join(config.exports, 'current'));
    commit = fs.readFileSync(path.join(folder, 'commit'), 'utf8').trim();
  } catch (err) {
    notServed(err);
    return null;
  }
  const server = createParticleLifeServer(config.host, path.join(folder, 'files'), log);
  server.on('error', notServed);
  // Not ", commit <id>": deploy.sh reads the board's own commit from a line that ends that way.
  return server.listen(port, '127.0.0.1', () =>
    log(`particle-life: listening on 127.0.0.1:${port} for ${config.host}, export ${commit}`),
  );
}
