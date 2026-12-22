/**
 * The gateway setup scripts of add-calendar-tool and add-github-status against a stand-in gateway: on
 * OneCLI 1.43, which dropped the per-agent secret and connection lists, each refuses before its first
 * write; on 1.42 each still runs through; `--remove` works on both. Kept here beside the calendar
 * script, like the shared draft guard's test.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPTS = [
  ['calendar', path.resolve(__dirname, '../setup-gateway.mjs'), 'gw-1'],
  ['GitHub status', path.resolve(__dirname, '../../add-github-status/setup-gateway.mjs'), 'gw-2'],
] as const;

type Version = '1.42' | '1.43.3';

let dir: string;
let server: http.Server;
let writes: string[];

/**
 * A gateway that requires its key, holding the default agent and, unless `toolAgents` is false, both
 * tools' agents, with the routes the scripts call.
 */
async function standIn(version: Version, toolAgents = true) {
  const agents = [
    { id: 'gw-0', identifier: 'default' },
    ...(toolAgents
      ? [
          { id: 'gw-1', identifier: 'calendar-tool' },
          { id: 'gw-2', identifier: 'github-status' },
        ]
      : []),
  ];
  const rules: { id: string; name: string; priority: number }[] = [];
  server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const url = req.url!;
    if (req.method !== 'GET') writes.push(`${req.method} ${url}`);
    const send = (status: number, value: unknown) => {
      res.statusCode = status;
      res.end(JSON.stringify(value));
    };
    // Like OneCLI, the key is checked before any route, the 410 shims included.
    if (req.headers.authorization !== 'Bearer gateway-key') return send(401, { error: 'Unauthorized' });
    const lists = url.match(/^\/v1\/agents\/([^/]+)\/(secrets|connections)$/);
    if (lists && version === '1.43.3') return send(410, { error: 'Removed; use /v1/policy' });
    if (lists && !agents.some((a) => a.id === lists[1])) return send(404, { error: 'Agent not found' });
    if (url === '/v1/agents' && req.method === 'GET') return send(200, agents);
    if (url.startsWith('/v1/policy/rules?status=')) return send(200, rules);
    if (url === '/v1/policy/rules' && req.method === 'POST') {
      rules.push({ id: `r-${rules.length}-${Date.now()}`, name: body.name, priority: rules.length });
      return send(201, {});
    }
    return send(200, {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(
    path.join(dir, '.env'),
    [
      `ONECLI_URL=http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      'ONECLI_API_KEY=gateway-key',
      'CALENDAR_TOOL_CALENDAR_ID=team@example.org',
      'CALENDAR_TOOL_CONNECTION_ID=conn-1',
      'CALENDAR_TOOL_GATEWAY_AGENT=calendar-tool',
      'GITHUB_STATUS_REPOS=nanoclaw=example/nanoclaw',
      'GITHUB_STATUS_GATEWAY_AGENT=github-status',
    ].join('\n') + '\n',
  );
}

/** Runs a script from the fixture's project root; spawned, not spawnSync, so the stand-in keeps serving. */
function run(script: string, ...args: string[]): Promise<{ status: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { cwd: dir });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (status) => resolve({ status, stderr }));
  });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-gateway-'));
  writes = [];
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

describe.each(SCRIPTS)('the %s setup script', (_name, script, agentId) => {
  // With its agent the first write would be the secret-mode PATCH; before the agent exists, its POST.
  it.each([
    ['with its agent', true],
    ['before its agent exists', false],
  ])('refuses on 1.43.3 %s, before its first write, naming the version it needs', async (_case, toolAgents) => {
    await standIn('1.43.3', toolAgents);
    const { status, stderr } = await run(script);
    expect(status).toBe(1);
    expect(stderr).toContain('This script needs OneCLI 1.42');
    expect(writes).toEqual([]);
  });

  it('runs through on 1.42 and publishes', async () => {
    await standIn('1.42');
    const { status } = await run(script);
    expect(status).toBe(0);
    expect(writes.at(-1)).toBe('POST /v1/policy/publish');
  });

  it.each(['1.42', '1.43.3'] as const)('removes its gateway agent with --remove on %s', async (version) => {
    await standIn(version);
    const { status } = await run(script, '--remove');
    expect(status).toBe(0);
    expect(writes).toEqual(['POST /v1/policy/publish', `DELETE /v1/agents/${agentId}`]);
  });
});
