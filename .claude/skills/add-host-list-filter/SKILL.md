---
name: add-host-list-filter
description: Add the host-list filter, a small forward proxy that stands in front of the credential gateway and lets one agent ("seat") reach only the exact hosts on its list. Installs the program and its tests only; no agent's traffic goes through it yet. Use when preparing to fence agents by host outside the gateway's own rules.
---

# Add the host-list filter

The gateway's rules apply to a request that carries an agent's login. A request without one skips them all. The
host-list filter closes that from outside the gateway: an agent whose only way out is its filter reaches the hosts on
its list, with its login, and nothing else.

This skill installs the program and its tests. **Nothing uses it yet:** no agent is connected to it, and the host
never starts it.

## What it does

One process serves one seat (an agent group). It passes CONNECT requests and full `http://` or `https://` addresses to
the gateway, with the address and the login as they were sent. It opens connections to the gateway only, never to the
host asked for. The first row that fits wins:

| Request | Enforcing | Watching (`--watch`) |
|---|---|---|
| Not CONNECT or a full address, or an address outside the strict pattern (`user@`, a trailing dot, `%` in the host) | 400 | 400 |
| No login, or one the gateway would not count | 407 | 407 |
| Username `open` | 403 | 403 |
| The Scout with "any": an IP address, a single word, `.local`, `.internal`, or a port other than 80 and 443 | 403 | 403 |
| The Scout with "any": a public name | passed on | passed on |
| A host on the seat's list, port 80 or 443 | passed on | passed on |
| Anything else | 403 | passed on, with one log line |

- **Watching is not harmless:** only the last row changes. Every other refusal holds in both modes.
- **The gateway's own answer** comes back with its status, headers and body, its 407 or 403 included. On a full
  address, Node adds `Connection` and `Keep-Alive` headers for its own side.
- **With the gateway down** the answer is 502, and one log line says why.
- **Known gap:** it sees names, not addresses, so a public name that points at a private address passes.
- **Not carried:** trailers, and a protocol upgrade (WebSocket) on a full address, which gets 502. Inside a CONNECT
  tunnel both pass untouched.

## The lists file

`host-lists.example.json` shows the shape. Under `seats`, each agent group id has a list of exact host names. Case is
ignored, and a subdomain needs its own entry. An empty list is allowed: that seat reaches nothing while enforcing.
The seat named under `scout`, and no other, may have `"any"` in place of a list: any public host.

The filter reads the file once, when it starts. It exits with an error that names the seat, and the entry where there
is one, when:

- the file is missing or unreadable;
- its own seat is not in the file;
- **any** seat's list holds a wildcard, scheme, path, port or IP address, or is not a list. One bad entry keeps every
  seat's filter from starting, so check the file before replacing one in use.

## Steps

Run from the NanoClaw project root. Safe to re-run.

```bash
mkdir -p src/host-list-filter
cp -p .claude/skills/add-host-list-filter/resources/*.ts src/host-list-filter/
pnpm exec vitest run src/host-list-filter
pnpm run build
```

- `rules.test.ts` covers the table, the login and the lists file, a row for each way to fail.
- `filter.test.ts` puts real sockets and a fake gateway on either side of the filter, and starts the program itself.
- `skill-sync.test.ts` fails if `src/host-list-filter/` and `resources/` differ. `resources/` is the canonical copy.

The skill adds files and edits none, so there is no wiring to test. It uses Node's own modules only.

## Running one by hand

```bash
node dist/host-list-filter/main.js <seat> <lists file> <gateway host> <gateway port> <port> [--watch]
```

It listens on every interface and prints one line with its seat and port. It can't tell who is calling: any login the
gateway would count gets this seat's hosts. So **its port must be reachable by its own seat alone**, the Scout's above
all.

## Troubleshooting

- **"did not start":** the rest of the line names the seat and the entry, or the file error. Fix the lists file.
- **Every request gets 407:** the client sent no login, sent two, or sent one the gateway would ignore. It must be one
  `Proxy-Authorization: Basic <base64>` header, with a capital `B` and padded base64.
- **502 with a log line:** the line ends in the error's code. `ECONNREFUSED` or `ENOTFOUND` means that the gateway is
  down, or that the gateway host or port given at the start is wrong.
- **502 with no log line:** it is the gateway's own answer, for a site it could not reach, say. An upgrade (see "Not
  carried") gets one too.
- **A connection error in place of a 403 or 502:** the client sent `Connection: close` and a very large body (30 MB
  in a trial, not 1 MB). Node closes such a connection as soon as it has answered.
