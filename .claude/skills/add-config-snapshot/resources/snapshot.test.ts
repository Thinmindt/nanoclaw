import { execFileSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The host's allowlist loader reads its path from config; point it at this test's fixture.
const mockState = vi.hoisted(() => ({ allowlistPath: '' }));
vi.mock('../config.js', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('../config.js')),
  get MOUNT_ALLOWLIST_PATH() {
    return mockState.allowlistPath;
  },
}));

import { SqliteDriver } from '../db/drivers/sqlite.js';
import { runMigrations } from '../db/migrations/index.js';
import { loadMountAllowlist } from '../modules/mount-security/index.js';
import { upgradeMarkerStatus, writeSnapshot, type SnapshotPaths } from './snapshot.js';

const NOW = new Date('2026-11-27T10:40:00Z');
// Assembled at run time so no secret scanner reads a token-shaped literal in the source.
const TOKEN_SHAPED = 'ghp_' + 'x'.repeat(36);

const AGENT = {
  id: 'gw-1',
  name: 'PM',
  identifier: 'pm',
  accessToken: 'agent-access-token',
  isDefault: false,
  secretMode: 'selective',
  createdAt: '2026-11-01T00:00:00.000Z',
  _count: { agentSecrets: 1, agentAppConnections: 1 },
};
const RULE = {
  id: 'r-1',
  scope: 'project',
  status: 'published',
  generation: 3,
  priority: 1,
  enabled: true,
  isDefault: false,
  logicalId: 'l-1',
  source: 'api',
  name: 'Seat sites: pm',
  description: null,
  action: 'allow',
  rateLimit: null,
  rateLimitWindow: null,
  requireApproval: false,
  conditions: null,
  identities: [{ type: 'agent', id: 'gw-1' }],
  // The three target shapes gateway 1.42.0 returns: a plain host, a secret injection, a connection.
  targets: [
    { kind: 'network', hostPattern: 'example.org', pathPattern: '/docs/*', method: 'GET' },
    {
      kind: 'network',
      hostPattern: 'api.example.org',
      pathPattern: null,
      method: null,
      secretId: 'sec-1',
      secretScope: null,
    },
    { kind: 'connection', connectionId: 'conn-1', tools: [] },
  ],
  createdAt: '2026-11-01T00:00:00.000Z',
};

let dir: string;
let paths: SnapshotPaths;
let server: http.Server;
let requested: string[];
let authorizations: (string | undefined)[];
let gateway: { agents: unknown[]; connections: unknown[]; rules: unknown[]; failing?: string };

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'config-snapshot-'));
  const out = path.join(dir, 'out');
  fs.mkdirSync(out);

  const raw = new Database(path.join(dir, 'v2.db'));
  await runMigrations(new SqliteDriver(raw));
  raw.exec(`
    INSERT INTO agent_groups (id, name, folder, created_at) VALUES
      ('ag-arch', 'Architect', 'architect', 't'), ('ag-pm', 'PM', 'pm', 't');
    INSERT INTO container_configs (agent_group_id, additional_mounts, updated_at) VALUES
      ('ag-pm', '[{"hostPath":"/home/u/workbench","containerPath":"workbench","readonly":false}]', 't');
    INSERT INTO messaging_groups (id, channel_type, platform_id, instance, name, unknown_sender_policy, created_at)
      VALUES ('mg-1', 'discord', 'c-1', 'default', '#pm', 'strict', 't');
    INSERT INTO messaging_group_agents (id, messaging_group_id, agent_group_id, created_at)
      VALUES ('w-1', 'mg-1', 'ag-pm', 't');
    INSERT INTO agent_message_policies (from_agent_group_id, to_agent_group_id, approver, created_at)
      VALUES ('ag-pm', 'ag-arch', 'discord:owner', 't');
    INSERT INTO agent_destinations (agent_group_id, local_name, target_type, target_id, created_at)
      VALUES ('ag-pm', 'architect', 'agent', 'ag-arch', 't');
  `);
  raw.close();

  // One root per case of the host's rule: allowReadWrite, readOnly (what /manage-mounts writes),
  // neither (read-only), and both (allowReadWrite wins).
  const allowlist = {
    allowedRoots: [
      { path: '/home/u/work', allowReadWrite: true, description: 'work' },
      { path: '/home/u/scratch', readOnly: false },
      { path: '/home/u/docs' },
      { path: '/home/u/both', allowReadWrite: false, readOnly: false },
    ],
  };
  mockState.allowlistPath = path.join(dir, 'mount-allowlist.json');
  fs.writeFileSync(path.join(dir, 'mount-allowlist.json'), JSON.stringify({ ...allowlist, blockedPatterns: [] }));
  fs.writeFileSync(path.join(dir, 'versions.json'), JSON.stringify({ 'onecli-gateway': '1.42.0' }));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '2.3.0' }));
  fs.writeFileSync(
    path.join(dir, '.env'),
    'ONECLI_API_KEY=planted-gateway-key\nCALENDAR_TOOL_AGENT_GROUPS=ag-pm\nGITHUB_STATUS_AGENT_GROUPS=ag-pm, ag-arch\n',
  );

  gateway = { agents: [AGENT], connections: [{ appConnectionId: 'conn-1', sessionPolicy: {} }], rules: [RULE] };
  requested = [];
  authorizations = [];
  const routes: Record<string, () => unknown> = {
    '/v1/agents': () => gateway.agents,
    '/v1/agents/gw-1/secrets': () => ['sec-1'],
    '/v1/agents/gw-1/connections': () => gateway.connections,
    '/v1/policy/rules?status=published': () => gateway.rules,
  };
  server = http.createServer((req, res) => {
    requested.push(`${req.method} ${req.url}`);
    authorizations.push(req.headers.authorization);
    res.setHeader('content-type', 'application/json');
    if (req.url === gateway.failing) res.statusCode = 500;
    res.end(JSON.stringify(req.url === gateway.failing ? { error: 'boom' } : routes[req.url!]()));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  paths = {
    dbPath: path.join(dir, 'v2.db'),
    allowlistPath: path.join(dir, 'mount-allowlist.json'),
    gatewayUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    pinPath: path.join(dir, 'versions.json'),
    projectRoot: dir,
    outDir: out,
  };
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('writeSnapshot', () => {
  it('writes a dated file and latest, with the write time and gateway pin on line one and only the listed fields', async () => {
    const dated = await writeSnapshot(paths, NOW);

    expect(dated).toBe(path.join(paths.outDir, '2026-11-27.json'));
    const text = fs.readFileSync(dated, 'utf-8');
    expect(fs.readFileSync(path.join(paths.outDir, 'latest.json'), 'utf-8')).toBe(text);
    expect(text.split('\n')[0]).toBe('{"written":"2026-11-27T10:40:00.000Z","gatewayPin":"1.42.0",');
    expect(JSON.parse(text)).toEqual({
      written: '2026-11-27T10:40:00.000Z',
      gatewayPin: '1.42.0',
      agentGroups: [
        { id: 'ag-arch', name: 'Architect', folder: 'architect' },
        { id: 'ag-pm', name: 'PM', folder: 'pm' },
      ],
      agentMessagePolicies: [{ from_agent_group_id: 'ag-pm', to_agent_group_id: 'ag-arch', approver: 'discord:owner' }],
      wirings: [
        {
          id: 'w-1',
          messaging_group_id: 'mg-1',
          agent_group_id: 'ag-pm',
          session_mode: 'shared',
          priority: 0,
          created_at: 't',
          engage_mode: null,
          engage_pattern: null,
          sender_scope: null,
          ignored_message_policy: null,
          threads: null,
        },
      ],
      messagingGroups: [{ id: 'mg-1', channel_type: 'discord', name: '#pm', unknown_sender_policy: 'strict' }],
      destinations: [{ agent_group_id: 'ag-pm', local_name: 'architect', target_type: 'agent', target_id: 'ag-arch' }],
      containerConfigs: [
        {
          agent_group_id: 'ag-pm',
          cli_scope: 'group',
          additional_mounts: [{ hostPath: '/home/u/workbench', containerPath: 'workbench', readonly: false }],
        },
      ],
      mountAllowlistRoots: [
        { path: '/home/u/work', allowReadWrite: true },
        { path: '/home/u/scratch', allowReadWrite: true },
        { path: '/home/u/docs', allowReadWrite: false },
        { path: '/home/u/both', allowReadWrite: false },
      ],
      envFlags: { CALENDAR_TOOL_AGENT_GROUPS: 'ag-pm', GITHUB_STATUS_AGENT_GROUPS: 'ag-pm, ag-arch' },
      // The fixture is no git checkout and has no marker.
      upgradeMarker: { current: 'no', checkoutCommit: 'unknown', markerCommit: null },
      gatewayAgents: [{ id: 'gw-1', identifier: 'pm', name: 'PM', secretIds: ['sec-1'], connectionIds: ['conn-1'] }],
      gatewayRules: [RULE],
    });
    // The agent list, each agent's secret and connection ids, the published rules; no secrets or connections list.
    expect(requested.sort()).toEqual([
      'GET /v1/agents',
      'GET /v1/agents/gw-1/connections',
      'GET /v1/agents/gw-1/secrets',
      'GET /v1/policy/rules?status=published',
    ]);
  });

  it('sends the gateway key from the env file as a Bearer header on every call, and no header without one', async () => {
    await writeSnapshot(paths, NOW);
    expect(new Set(authorizations)).toEqual(new Set(['Bearer planted-gateway-key']));

    fs.writeFileSync(path.join(dir, '.env'), 'CALENDAR_TOOL_AGENT_GROUPS=ag-pm\n');
    authorizations = [];
    await writeSnapshot(paths, NOW);
    expect(new Set(authorizations)).toEqual(new Set([undefined]));
  });

  it('replaces latest by rename, so a reader holding the old copy never sees it rewritten in place', async () => {
    await writeSnapshot(paths, NOW);
    const latest = path.join(paths.outDir, 'latest.json');
    const held = path.join(dir, 'held.json');
    fs.linkSync(latest, held);
    const old = fs.readFileSync(held, 'utf-8');

    await writeSnapshot(paths, new Date('2026-11-28T10:40:00Z'));

    expect(fs.readFileSync(held, 'utf-8')).toBe(old);
    expect(fs.readFileSync(latest, 'utf-8')).not.toBe(old);
  });

  it('opens the database read-only, so a missing one is not created', async () => {
    const missing = path.join(dir, 'missing.db');

    await expect(writeSnapshot({ ...paths, dbPath: missing }, NOW)).rejects.toThrow();

    expect(fs.existsSync(missing)).toBe(false);
  });

  it("reports each allowlist root's flag as the host's own loader reads it", async () => {
    const snapshot = JSON.parse(fs.readFileSync(await writeSnapshot(paths, NOW), 'utf-8'));

    const host = loadMountAllowlist()!.allowedRoots.map((r) => ({ path: r.path, allowReadWrite: r.allowReadWrite }));
    expect(snapshot.mountAllowlistRoots).toEqual(host);
  });

  it.each([
    ['an unknown key', () => (gateway.rules = [{ ...RULE, planted: 'x' }]), 'unknown key gatewayRules[].planted'],
    [
      'a prefix-shaped value',
      () => (gateway.agents = [{ ...AGENT, name: TOKEN_SHAPED }]),
      'credential-shaped value at gatewayAgents[].name',
    ],
    [
      'a field the gateway no longer returns',
      () => (gateway.connections = [{ id: 'conn-1' }]),
      'missing field appConnectionId',
    ],
    [
      'a gateway error',
      () => (gateway.failing = '/v1/policy/rules?status=published'),
      '/v1/policy/rules?status=published → HTTP 500',
    ],
  ])('fails on %s and leaves the last good copy', async (_case, plant, problem) => {
    await writeSnapshot(paths, NOW);
    const good = fs.readFileSync(path.join(paths.outDir, 'latest.json'), 'utf-8');

    plant();
    await expect(writeSnapshot(paths, new Date('2026-11-28T10:40:00Z'))).rejects.toThrow(problem);

    expect(fs.readFileSync(path.join(paths.outDir, 'latest.json'), 'utf-8')).toBe(good);
    expect(fs.readdirSync(paths.outDir)).toEqual(['2026-11-27.json', 'latest.json']);
  });

  it('reads yes for a checkout stamped at its own commit and tree, as the stamp writes them', async () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    git('init', '-q');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
    fs.mkdirSync(path.join(dir, 'data'));
    const marker = { version: '2.3.0', commit: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}') };
    fs.writeFileSync(path.join(dir, 'data', 'upgrade-state.json'), JSON.stringify(marker));

    const snapshot = JSON.parse(fs.readFileSync(await writeSnapshot(paths, NOW), 'utf-8'));

    expect(snapshot.upgradeMarker).toEqual({
      current: 'yes',
      checkoutCommit: marker.commit,
      markerCommit: marker.commit,
    });
  });
});

describe('upgradeMarkerStatus', () => {
  const code = { version: '2.3.0', commit: 'c2', tree: 't2' };

  it('says yes when the marker matches the checkout', () => {
    expect(upgradeMarkerStatus({ ...code }, code)).toEqual({
      current: 'yes',
      checkoutCommit: 'c2',
      markerCommit: 'c2',
    });
  });

  it('says no, with both commits, when the checkout moved past the marker', () => {
    const marker = { version: '2.3.0', commit: 'c1', tree: 't1' };
    expect(upgradeMarkerStatus(marker, code)).toEqual({ current: 'no', checkoutCommit: 'c2', markerCommit: 'c1' });
  });

  it('says no when there is no marker', () => {
    expect(upgradeMarkerStatus(null, code).current).toBe('no');
  });

  it('says unknown when git cannot name the checkout', () => {
    const unnamed = { version: '2.3.0', commit: 'unknown', tree: 'unknown' };
    expect(upgradeMarkerStatus({ ...code }, unnamed).current).toBe('unknown');
  });
});
