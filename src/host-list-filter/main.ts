/**
 * One seat's host-list filter:
 * `node dist/host-list-filter/main.js <seat> <lists file> <gateway host> <gateway port> <port> [--watch]`.
 * A bad lists file, or a seat that isn't in it, ends it before it listens.
 */
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import { parseArgs } from 'node:util';

import { createFilter } from './filter.js';
import { hostsOf, type Hosts } from './rules.js';

const { values, positionals } = parseArgs({
  options: { watch: { type: 'boolean', default: false } },
  allowPositionals: true,
});
const [seat, listsFile, gatewayHost, gatewayPort, port] = positionals;

let hosts: Hosts;
try {
  hosts = hostsOf(seat, fs.readFileSync(listsFile, 'utf8'));
} catch (err) {
  throw new Error(`host-list-filter for seat "${seat}" did not start: ${(err as Error).message}`, { cause: err });
}

const gateway = { host: gatewayHost, port: Number(gatewayPort) };
const server = createFilter({ seat, hosts, watching: values.watch, gateway });
server.listen(Number(port), () => {
  const mode = values.watch ? 'watching' : 'enforcing';
  console.log(`host-list-filter: seat ${seat}, ${mode}, on port ${(server.address() as AddressInfo).port}`);
});
