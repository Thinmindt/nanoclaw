/**
 * The host-list filter: a forward proxy for one seat that stands in front of the credential gateway. It judges each
 * request (rules.ts) and passes it to the gateway with its address and login as they came. It opens no other
 * connection: a host is never looked up or dialed here, and with the gateway down the answer is 502.
 */
import http from 'node:http';
import { pipeline, type Duplex } from 'node:stream';

import { judge, type Hosts } from './rules.js';

export interface FilterOptions {
  seat: string;
  hosts: Hosts;
  /** Pass a logged-in request to an unlisted host and log it, in place of a 403. */
  watching: boolean;
  gateway: { host: string; port: number };
}

type Refusal = 400 | 403 | 407 | 502;

/** The filter, not yet listening. */
export function createFilter({ seat, hosts, watching, gateway }: FilterOptions): http.Server {
  const refusalOf = (req: http.IncomingMessage): Refusal | undefined => {
    const logins = req.headersDistinct['proxy-authorization'] ?? [];
    const verdict = judge({ method: req.method!, address: req.url!, logins }, hosts, watching);
    if (!verdict.pass) return verdict.status;
    if (verdict.unlisted) console.log(`host-list-filter: seat ${seat} passed to unlisted host ${verdict.unlisted}`);
    return undefined;
  };

  const passOn = (req: http.IncomingMessage): http.ClientRequest =>
    http.request({
      ...gateway,
      method: req.method,
      path: req.url,
      headers: withoutTrailer(req.rawHeaders),
      agent: false,
    });

  /** Logs why the gateway gave no full answer, unless it is the client that left. Not every error has a message. */
  const logFailure = (client: { destroyed: boolean }, err: NodeJS.ErrnoException): void => {
    if (!client.destroyed) console.log(`host-list-filter: seat ${seat}: the gateway connection failed: ${err.code}`);
  };

  const server = http.createServer((req, res) => {
    const refusal = refusalOf(req);
    if (refusal) return refuse(res, refusal);

    const outgoing = passOn(req);
    res.on('close', () => outgoing.destroy());
    outgoing.on('error', (err) => logFailure(res, err)); // 'close' follows
    outgoing.on('response', (answer) => {
      res.sendDate = false;
      res.writeHead(answer.statusCode!, answer.statusMessage, withoutTrailer(answer.rawHeaders));
      pipeline(answer, res, () => {});
    });
    req.pipe(outgoing);
    // Set after pipe(), which pauses the request at this same event.
    outgoing.on('close', () => {
      if (!res.headersSent) refuse(res, 502); // on an error, and on a 101, which raises none
      req.resume(); // a client may send its whole body before it reads the answer
    });
  });

  server.on('connect', (req: http.IncomingMessage, client: Duplex, sentBehind: Buffer) => {
    client.on('error', () => {}); // a reset; 'close' follows
    const refusal = refusalOf(req);
    if (refusal) return refuseConnect(client, refusal);

    const outgoing = passOn(req);
    client.on('close', () => outgoing.destroy()); // does nothing once the tunnel is open
    outgoing.on('error', (err) => {
      logFailure(client, err);
      refuseConnect(client, 502);
    });
    outgoing.on('connect', (answer, tunnel, answeredBehind) => {
      tunnel.on('error', () => client.destroy());
      client.on('close', () => tunnel.destroy());
      client.write(headOf(answer.statusCode!, answer.statusMessage!, answer.rawHeaders), 'latin1');
      client.write(answeredBehind);
      tunnel.pipe(client);
      if (answer.statusCode === 200) {
        tunnel.write(sentBehind);
        client.pipe(tunnel);
        tunnel.on('close', () => client.resume()); // pipe() pauses it, and unread bytes would keep it from closing
      } else {
        // No tunnel: the gateway would read the client's next bytes as a new request, and nothing here would judge it.
        client.resume();
        tunnel.end();
      }
    });
    outgoing.end();
  });

  return server;
}

function refusalHeaders(status: Refusal): string[] {
  return status === 407 ? ['Proxy-Authenticate', 'Basic realm="host-list filter"'] : [];
}

function refuse(res: http.ServerResponse, status: Refusal): void {
  res.writeHead(status, refusalHeaders(status)).end();
}

function refuseConnect(client: Duplex, status: Refusal): void {
  client.resume(); // unread bytes would keep the socket from closing
  client.end(headOf(status, http.STATUS_CODES[status]!, refusalHeaders(status)));
}

function headOf(status: number, message: string, rawHeaders: string[]): string {
  const lines = [`HTTP/1.1 ${status} ${message}`];
  for (let i = 0; i < rawHeaders.length; i += 2) lines.push(`${rawHeaders[i]}: ${rawHeaders[i + 1]}`);
  return lines.join('\r\n') + '\r\n\r\n';
}

/** Trailers are not carried, and Node throws on the header that announces them when the body is not chunked. */
function withoutTrailer(rawHeaders: string[]): string[] {
  return rawHeaders.filter((_, i) => rawHeaders[i - (i % 2)].toLowerCase() !== 'trailer');
}
