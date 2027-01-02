/**
 * What the host-list filter decides, with no network, file or clock: which hosts a seat's list holds, and what happens
 * to one request. The first line of `judge` that fits wins.
 */
import { isUtf8 } from 'node:buffer';

const HOST = '[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*';
const PORT = '[1-9][0-9]*';

const LIST_ENTRY = new RegExp(`^${HOST}$`);
const CONNECT_ADDRESS = new RegExp(`^(?<host>${HOST}):(?<port>${PORT})$`);
// Lowercase schemes only, and only visible ASCII after the host: Node throws when it is given a tab to send on.
const FULL_ADDRESS = new RegExp(`^(?<scheme>https?)://(?<host>${HOST})(?::(?<port>${PORT}))?(?:/[!-~]*)?$`);

/** A last part that starts with a digit can be an IP address: `1.2.3.4`, and also `127.1` and `1.0x7f`. */
const LAST_PART_STARTS_WITH_LETTER = /(?:^|\.)[a-z][^.]*$/i;

/** The exact lowercase hosts a seat may reach, or "any" public host. */
export type Hosts = ReadonlySet<string> | 'any';

export type Verdict = { pass: true; unlisted?: string } | { pass: false; status: 400 | 403 | 407 };

/**
 * The seat's hosts from the lists file: `{ "scout": "<seat>", "seats": { "<seat>": ["host", ...] } }`, where the seat
 * named under `scout`, and no other, may have "any" in place of a list. Every seat's list is checked, so a bad entry
 * shows at the next start of any seat's filter.
 */
export function hostsOf(seat: string, listsFile: string): Hosts {
  const { scout, seats } = JSON.parse(listsFile) as { scout?: unknown; seats: Record<string, unknown> };
  const lists = new Map(Object.entries(seats).map(([id, list]) => [id, readList(id, list, id === scout)]));
  const hosts = lists.get(seat);
  if (!hosts) throw new Error(`seat "${seat}" is not in the lists file`);
  return hosts;
}

function readList(seat: string, list: unknown, isScout: boolean): Hosts {
  if (list === 'any' && isScout) return 'any';
  if (!Array.isArray(list)) {
    throw new Error(`seat "${seat}": ${JSON.stringify(list)} is not a list of hosts ("any" is for the Scout alone)`);
  }
  return new Set(
    list.map((entry: unknown) => {
      if (typeof entry !== 'string' || !LIST_ENTRY.test(entry) || !LAST_PART_STARTS_WITH_LETTER.test(entry)) {
        throw new Error(
          `seat "${seat}": ${JSON.stringify(entry)} is not an exact host name ` +
            '(no wildcard, scheme, path, port or IP address)',
        );
      }
      return entry.toLowerCase();
    }),
  );
}

/** `address` is the request's address as it was sent; `logins` is every Proxy-Authorization value it carried. */
export function judge(
  request: { method: string; address: string; logins: string[] },
  hosts: Hosts,
  watching: boolean,
): Verdict {
  const target = parseAddress(request.method, request.address);
  if (!target) return { pass: false, status: 400 };

  const username = usernameOf(request.logins);
  if (username === undefined) return { pass: false, status: 407 };
  // OneCLI 2.20.0 skips its per-request rules for this username.
  if (username === 'open') return { pass: false, status: 403 };

  const { host, port } = target;
  const webPort = port === '80' || port === '443';
  if (hosts === 'any') return webPort && isPublicName(host) ? { pass: true } : { pass: false, status: 403 };
  if (webPort && hosts.has(host)) return { pass: true };
  return watching ? { pass: true, unlisted: `${host}:${port}` } : { pass: false, status: 403 };
}

function parseAddress(method: string, address: string): { host: string; port: string } | undefined {
  const parts = (method === 'CONNECT' ? CONNECT_ADDRESS : FULL_ADDRESS).exec(address)?.groups;
  if (!parts) return undefined;
  return { host: parts.host.toLowerCase(), port: parts.port ?? (parts.scheme === 'https' ? '443' : '80') };
}

/**
 * The username of a login the gateway would count, or undefined. The gateway ignores a login it can't read and then
 * applies no rules, so this is never looser than its own reading (OneCLI v1.43.3, apps/gateway/src/inject.rs:82-98).
 */
function usernameOf(logins: string[]): string | undefined {
  if (logins.length !== 1 || !logins[0].startsWith('Basic ')) return undefined;
  const encoded = logins[0].slice('Basic '.length);
  const decoded = Buffer.from(encoded, 'base64');
  if (decoded.toString('base64') !== encoded || !isUtf8(decoded)) return undefined;
  const login = decoded.toString();
  // The token is the password, or the username when there is no password: it is empty only here.
  if (login === '' || login === ':') return undefined;
  return login.split(':')[0];
}

function isPublicName(host: string): boolean {
  return host.includes('.') && LAST_PART_STARTS_WITH_LETTER.test(host) && !/\.(?:local|internal)$/.test(host);
}
