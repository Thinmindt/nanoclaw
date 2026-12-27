import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, it } from 'vitest';

const LOOKUP = fs.readFileSync(path.join(__dirname, 'list-agents.sh'), 'utf8');
const AGENT = { id: 'oc-sales', name: 'Sales', identifier: 'ag-sales' };
const LISTING = { hint: 'h', data: [{ ...AGENT, accessToken: 'made-up-token', addedLater: 'made-up-field' }] };

let bin: string;

beforeEach(() => {
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'list-agents-'));
});
afterEach(() => fs.rmSync(bin, { recursive: true, force: true }));

function run(script: string, onecli: string) {
  fs.writeFileSync(path.join(bin, 'onecli'), `#!/bin/sh\n${onecli}\n`, { mode: 0o755 });
  return spawnSync('sh', ['-c', script], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    encoding: 'utf8',
  });
}
const listing = `[ "$*" = "agents list --max 0" ] && echo '${JSON.stringify(LISTING)}'`;

it('prints name, group id and agent id, and no other field of the listing', () => {
  const r = run(LOOKUP, listing);
  expect(JSON.parse(r.stdout)).toEqual({ data: [AGENT] });
  expect(r.stdout + r.stderr).not.toContain('made-up');

  // The same listing with the picking taken out, so the line above can fail.
  const unpicked = run(LOOKUP.replace(' | {name, identifier, id}', ''), listing);
  expect(unpicked.stdout).toContain('made-up-token');
  expect(unpicked.stdout).toContain('made-up-field');
});

it('fails when the listing fails', () => {
  expect(run(LOOKUP, 'exit 1').status).not.toBe(0);
});
