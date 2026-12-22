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
import { isUpgradeCurrent, writeUpgradeState } from '../upgrade-state.js';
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
  _count: { agentSecrets: 2, agentAppConnections: 1 },
};
// A second selective agent with grants of its own, and the gateway's default agent in all mode, which
// gets every secret and so has no "Equipment access" rules on 1.42.
const AGENT_2 = { ...AGENT, id: 'gw-2', name: 'Architect', identifier: 'architect' };
const AGENT_ALL = { ...AGENT, id: 'gw-3', name: 'Default Agent', identifier: 'default', secretMode: 'all' };
// Each agent's per-agent lists as gateway 1.42 serves them: what main copied into the export.
const LISTS: Record<string, { secrets: string[]; connections: string[] }> = {
  'gw-1': { secrets: ['sec-1', 'sec-2'], connections: ['conn-1'] },
  'gw-2': { secrets: ['sec-3'], connections: [] },
  'gw-3': { secrets: [], connections: [] },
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
    // A connection on a rule the gateway did not write (source "api") is no grant.
    { kind: 'connection', connectionId: 'conn-9', tools: [] },
  ],
  createdAt: '2026-11-01T00:00:00.000Z',
};
/** One rule per grant, the shape gateway 1.42 writes for a selective agent's lists and 1.43.3 keeps. */
const equipment = (id: string, agentId: string, target: Record<string, unknown>) => ({
  ...RULE,
  id,
  logicalId: `l-${id}`,
  source: 'equipment',
  name: 'Equipment access',
  identities: [{ type: 'agent', id: agentId }],
  targets: [target],
});
const RULES = [
  RULE,
  equipment('r-2', 'gw-1', { kind: 'secret', secretId: 'sec-1', secretScope: 'project' }),
  equipment('r-3', 'gw-1', { kind: 'secret', secretId: 'sec-2', secretScope: 'project' }),
  equipment('r-4', 'gw-1', { kind: 'connection', connectionId: 'conn-1', tools: [] }),
  equipment('r-5', 'gw-2', { kind: 'secret', secretId: 'sec-3', secretScope: 'project' }),
  // Named by hand like the gateway's own: no grant, since only the gateway sets source "equipment".
  {
    ...RULE,
    id: 'r-6',
    logicalId: 'l-r-6',
    name: 'Equipment access',
    action: 'block',
    targets: [{ kind: 'secret', secretId: 'sec-9', secretScope: 'project' }],
  },
];
const GATEWAY_AGENTS = [
  {
    id: 'gw-1',
    identifier: 'pm',
    name: 'PM',
    secretMode: 'selective',
    secretIds: ['sec-1', 'sec-2'],
    connectionIds: ['conn-1'],
  },
  {
    id: 'gw-2',
    identifier: 'architect',
    name: 'Architect',
    secretMode: 'selective',
    secretIds: ['sec-3'],
    connectionIds: [],
  },
  { id: 'gw-3', identifier: 'default', name: 'Default Agent', secretMode: 'all' },
];

let dir: string;
let paths: SnapshotPaths;
let server: http.Server;
let requested: string[];
let authorizations: (string | undefined)[];
let gateway: { agents: unknown[]; rules: unknown[]; listsGone?: boolean; failing?: string };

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

  gateway = { agents: [AGENT, AGENT_2, AGENT_ALL], rules: RULES };
  requested = [];
  authorizations = [];
  const routes: Record<string, () => unknown> = {
    '/v1/agents': () => gateway.agents,
    '/v1/policy/rules?status=published': () => gateway.rules,
  };
  for (const [id, lists] of Object.entries(LISTS)) {
    routes[`/v1/agents/${id}/secrets`] = () => lists.secrets;
    routes[`/v1/agents/${id}/connections`] = () =>
      lists.connections.map((appConnectionId) => ({ appConnectionId, sessionPolicy: {} }));
  }
  server = http.createServer((req, res) => {
    requested.push(`${req.method} ${req.url}`);
    authorizations.push(req.headers.authorization);
    res.setHeader('content-type', 'application/json');
    // Gateway 1.43.3 answers 410 Gone for both per-agent lists, for any agent id.
    const gone = gateway.listsGone && /^\/v1\/agents\/[^/]+\/(secrets|connections)$/.test(req.url!);
    res.statusCode = req.url === gateway.failing ? 500 : gone ? 410 : 200;
    res.end(JSON.stringify(res.statusCode === 200 ? routes[req.url!]() : { error: 'boom' }));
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
      gatewayAgents: GATEWAY_AGENTS,
      gatewayRules: RULES,
    });
    // The agent list and the published rules; no per-agent list, no secrets or connections list.
    expect(requested.sort()).toEqual(['GET /v1/agents', 'GET /v1/policy/rules?status=published']);
  });

  it("on 1.43.3, where both per-agent lists answer 410, still writes every agent's secrets and connections", async () => {
    gateway.listsGone = true;
    const snapshot = JSON.parse(fs.readFileSync(await writeSnapshot(paths, NOW), 'utf-8'));
    expect(snapshot.gatewayAgents).toEqual(GATEWAY_AGENTS);
  });

  it('on 1.42, gives each selective agent the secrets and connections its own lists hold, as main wrote them', async () => {
    const snapshot = JSON.parse(fs.readFileSync(await writeSnapshot(paths, NOW), 'utf-8'));
    const selective = snapshot.gatewayAgents.filter((a: { secretMode: string }) => a.secretMode === 'selective');
    expect(selective).toHaveLength(2);
    for (const a of selective) {
      expect(new Set(a.secretIds)).toEqual(new Set(LISTS[a.id].secrets));
      expect(new Set(a.connectionIds)).toEqual(new Set(LISTS[a.id].connections));
    }
  });

  it('shows an agent in all mode by its mode, never as holding nothing', async () => {
    const snapshot = JSON.parse(fs.readFileSync(await writeSnapshot(paths, NOW), 'utf-8'));
    expect(snapshot.gatewayAgents.find((a: { id: string }) => a.id === 'gw-3')).toEqual({
      id: 'gw-3',
      identifier: 'default',
      name: 'Default Agent',
      secretMode: 'all',
    });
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
      () => (gateway.agents = [{ ...AGENT, secretMode: undefined }]),
      'missing field secretMode',
    ],
    ['a gateway error on the agent list', () => (gateway.failing = '/v1/agents'), '/v1/agents → HTTP 500'],
    [
      'a gateway error on the rules',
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

  it("agrees with the host's own tripwire: yes at the stamp, no with both commits once the checkout moves on", async () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    const commit = () => git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
    const read = async () => JSON.parse(fs.readFileSync(await writeSnapshot(paths, NOW), 'utf-8')).upgradeMarker;
    git('init', '-q');
    commit();
    const stamped = writeUpgradeState({ via: 'test', projectRoot: dir }).commit;

    expect(await read()).toEqual({ current: 'yes', checkoutCommit: stamped, markerCommit: stamped });
    expect(isUpgradeCurrent(dir)).toBe(true);

    commit();
    expect(await read()).toEqual({ current: 'no', checkoutCommit: git('rev-parse', 'HEAD'), markerCommit: stamped });
    expect(isUpgradeCurrent(dir)).toBe(false);
  });
});

describe('upgradeMarkerStatus', () => {
  it('says unknown when git cannot name the checkout', () => {
    const marker = { version: '2.3.0', commit: 'c1', tree: 't1' };
    const unnamed = { version: '2.3.0', commit: 'unknown', tree: 'unknown' };
    expect(upgradeMarkerStatus(marker, unnamed).current).toBe('unknown');
  });

  it('says no when only the version differs, as a stamp given a version leaves it', () => {
    const marker = { version: '2.2.0', commit: 'c1', tree: 't1' };
    const code = { version: '2.3.0', commit: 'c1', tree: 't1' };
    expect(upgradeMarkerStatus(marker, code).current).toBe('no');
  });
});
