/**
 * A read-only, secret-free snapshot of the live config that decides who can reach whom, written for
 * the Project Manager to read (the `add-config-snapshot` skill).
 *
 * Inputs: the central DB opened read-only, the mount allowlist, the gateway's agent list with each
 * agent's secret mode, its published rule list (which also gives each selective agent's secret and
 * connection ids, see `EQUIPMENT`), and from the env file only the access flags in `ENV_FLAGS`, through `readEnvFile`,
 * which returns just the keys asked for; and the upgrade marker with the checkout's version, commit and
 * tree, so a reader learns when the host would refuse its next start. The gateway key, `ONECLI_API_KEY`, is read on its own and
 * only sent to the gateway; it is never in the snapshot. Never the gateway's secrets or connections lists.
 * `src/config.ts` reads every key it knows from the env file, so its paths are not used here.
 *
 * `checkSnapshot` decides whether a snapshot may be written; `writeSnapshot` writes only after it
 * passes, so a refused or failed run leaves the last good copy in place.
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

import Database from 'better-sqlite3';

import { looksLikeCredential } from '../drivers/types.js';
import { envValue, readEnvFile } from '../env.js';

type Row = Record<string, unknown>;

/** The env flags that decide which agent groups may use a host tool: lists of group ids. */
const ENV_FLAGS = ['CALENDAR_TOOL_AGENT_GROUPS', 'GITHUB_STATUS_AGENT_GROUPS', 'PLAYGROUND_AGENT_GROUPS'];

const QUERIES = {
  agentGroups: 'SELECT id, name, folder FROM agent_groups ORDER BY id',
  agentMessagePolicies:
    'SELECT from_agent_group_id, to_agent_group_id, approver FROM agent_message_policies ORDER BY 1, 2',
  wirings: 'SELECT * FROM messaging_group_agents ORDER BY id',
  messagingGroups: 'SELECT id, channel_type, name, unknown_sender_policy FROM messaging_groups ORDER BY id',
  destinations: 'SELECT agent_group_id, local_name, target_type, target_id FROM agent_destinations ORDER BY 1, 2',
  containerConfigs: 'SELECT agent_group_id, cli_scope, additional_mounts FROM container_configs ORDER BY 1',
};

/**
 * Every key the snapshot may hold, by path (`[]` for an array element). A key outside this list
 * refuses the whole snapshot: a column a migration adds, or a field a new gateway version returns,
 * is read by the operator and listed here before it reaches the Project Manager.
 */
export const ALLOWED_KEYS = new Set([
  'written',
  'gatewayPin',
  'agentGroups',
  'agentGroups[].id',
  'agentGroups[].name',
  'agentGroups[].folder',
  'agentMessagePolicies',
  'agentMessagePolicies[].from_agent_group_id',
  'agentMessagePolicies[].to_agent_group_id',
  'agentMessagePolicies[].approver',
  'wirings',
  ...[
    'id',
    'messaging_group_id',
    'agent_group_id',
    'session_mode',
    'priority',
    'created_at',
    'engage_mode',
    'engage_pattern',
    'sender_scope',
    'ignored_message_policy',
    'threads',
  ].map((column) => `wirings[].${column}`),
  'messagingGroups',
  'messagingGroups[].id',
  'messagingGroups[].channel_type',
  'messagingGroups[].name',
  'messagingGroups[].unknown_sender_policy',
  'destinations',
  'destinations[].agent_group_id',
  'destinations[].local_name',
  'destinations[].target_type',
  'destinations[].target_id',
  'containerConfigs',
  'containerConfigs[].agent_group_id',
  'containerConfigs[].cli_scope',
  'containerConfigs[].additional_mounts',
  'containerConfigs[].additional_mounts[].hostPath',
  'containerConfigs[].additional_mounts[].containerPath',
  'containerConfigs[].additional_mounts[].readonly',
  'mountAllowlistRoots',
  'mountAllowlistRoots[].path',
  'mountAllowlistRoots[].allowReadWrite',
  'envFlags',
  ...ENV_FLAGS.map((flag) => `envFlags.${flag}`),
  'upgradeMarker',
  'upgradeMarker.current',
  'upgradeMarker.checkoutCommit',
  'upgradeMarker.markerCommit',
  'gatewayAgents',
  'gatewayAgents[].id',
  'gatewayAgents[].identifier',
  'gatewayAgents[].name',
  'gatewayAgents[].secretMode',
  'gatewayAgents[].secretIds',
  'gatewayAgents[].connectionIds',
  // The published rules exactly as the list endpoint of gateway 1.42.0 and 1.43.3 returns them.
  'gatewayRules',
  ...[
    'id',
    'scope',
    'status',
    'generation',
    'priority',
    'enabled',
    'isDefault',
    'logicalId',
    'source',
    'name',
    'description',
    'action',
    'rateLimit',
    'rateLimitWindow',
    'requireApproval',
    'conditions',
    'identities',
    'identities[].type',
    'identities[].id',
    'targets',
    'targets[].kind',
    'targets[].hostPattern',
    'targets[].pathPattern',
    'targets[].method',
    'targets[].secretId',
    'targets[].secretScope',
    'targets[].connectionId',
    'targets[].tools',
    'createdAt',
  ].map((key) => `gatewayRules[].${key}`),
]);

/** Each problem names a key path, never a value, so a refusal can be logged safely. */
export function checkSnapshot(value: unknown, at = ''): string[] {
  if (typeof value === 'string') return looksLikeCredential(value) ? [`credential-shaped value at ${at}`] : [];
  if (Array.isArray(value)) return value.flatMap((item) => checkSnapshot(item, `${at}[]`));
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) => {
    const keyPath = at ? `${at}.${key}` : key;
    return ALLOWED_KEYS.has(keyPath) ? checkSnapshot(child, keyPath) : [`unknown key ${keyPath}`];
  });
}

/** Valid JSON whose first line carries the write time and the gateway pin. */
export function renderSnapshot(written: string, gatewayPin: string, body: Row): string {
  const header = `{"written":${JSON.stringify(written)},"gatewayPin":${JSON.stringify(gatewayPin)},`;
  return header + JSON.stringify(body, null, 2).slice(1) + '\n';
}

function readDb(dbPath: string): Row {
  const db = new Database(dbPath, { readonly: true });
  const sections: Row = {};
  for (const [name, sql] of Object.entries(QUERIES)) sections[name] = db.prepare(sql).all();
  db.close();
  sections.containerConfigs = (sections.containerConfigs as Row[]).map((c) => ({
    ...c,
    additional_mounts: JSON.parse(c.additional_mounts as string),
  }));
  return sections;
}

async function getJson<T>(url: string, apiKey: string | undefined): Promise<T> {
  const res = await fetch(url, apiKey ? { headers: { Authorization: `Bearer ${apiKey}` } } : undefined);
  if (!res.ok) throw new Error(`GET ${url} → HTTP ${res.status}`);
  return res.json() as Promise<T>;
}

/** A field picked by name; one the source stopped returning refuses the snapshot instead of going missing. */
function field(row: Row, key: string): unknown {
  if (row[key] === undefined) throw new Error(`snapshot refused, nothing written: missing field ${key}`);
  return row[key];
}

/** The host's rule for a root (normalizeRoot, src/modules/mount-security/index.ts): allowReadWrite, else !readOnly, else read-only. */
function allowsReadWrite(root: Row): boolean {
  if (typeof root.allowReadWrite === 'boolean') return root.allowReadWrite;
  if (typeof root.readOnly === 'boolean') return !root.readOnly;
  return false;
}

/**
 * The source of the rules that hold a selective agent's grants: gateway 1.42 writes one allow rule per
 * secret and connection in its per-agent lists, named "Equipment access", and 1.43 keeps the rules but
 * drops the lists (410). Only the gateway sets this source; a rule's name is free text.
 */
const EQUIPMENT = 'equipment';

/** A selective agent's secret and connection ids, from the published `EQUIPMENT` rules that name it. */
function grantsOf(agentId: unknown, rules: Row[]) {
  const targets = rules
    .filter((r) => r.source === EQUIPMENT && (r.identities as Row[]).some((i) => i.id === agentId))
    .flatMap((r) => r.targets as Row[]);
  return {
    secretIds: targets.filter((t) => t.kind === 'secret').map((t) => t.secretId),
    connectionIds: targets.filter((t) => t.kind === 'connection').map((t) => t.connectionId),
  };
}

async function readGateway(gatewayUrl: string, apiKey: string | undefined): Promise<Row> {
  const get = <T>(path: string) => getJson<T>(gatewayUrl + path, apiKey);
  const agents = await get<Row[]>('/v1/agents');
  const gatewayRules = await get<Row[]>('/v1/policy/rules?status=published');
  const gatewayAgents = agents.map((a) => ({
    id: field(a, 'id'),
    identifier: field(a, 'identifier'),
    name: field(a, 'name'),
    secretMode: field(a, 'secretMode'),
    // An agent in all mode gets every secret and has no such rules; its mode alone says what it holds.
    ...(a.secretMode === 'selective' ? grantsOf(a.id, gatewayRules) : {}),
  }));
  return { gatewayAgents, gatewayRules };
}

interface CodeIdentity {
  version: string;
  commit: string;
  tree: string;
}

/**
 * Whether the host would start: the upgrade marker compared with the checkout the way the startup
 * tripwire compares them (`isUpgradeCurrent`, src/upgrade-state.ts). `unknown` when git cannot name
 * the checkout, where the tripwire accepts the version alone; a reader takes it as no.
 */
export function upgradeMarkerStatus(marker: CodeIdentity | null, code: CodeIdentity) {
  const status = (current: 'yes' | 'no' | 'unknown') => ({
    current,
    checkoutCommit: code.commit,
    markerCommit: marker?.commit ?? null,
  });
  if (marker === null) return status('no');
  if (code.commit === 'unknown') return status('unknown');
  const same = marker.version === code.version && marker.commit === code.commit && marker.tree === code.tree;
  return status(same ? 'yes' : 'no');
}

// Read here, not through src/upgrade-state.ts, which loads src/config.ts and with it the env file's keys.
function readCodeIdentity(projectRoot: string): CodeIdentity {
  const { version } = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf-8'));
  const git = (rev: string) =>
    execFileSync('git', ['rev-parse', '--verify', rev], {
      cwd: projectRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  try {
    return { version, commit: git('HEAD'), tree: git('HEAD^{tree}') };
  } catch {
    return { version, commit: 'unknown', tree: 'unknown' };
  }
}

function readMarker(projectRoot: string): CodeIdentity | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(projectRoot, 'data', 'upgrade-state.json'), 'utf-8'));
  } catch {
    return null;
  }
}

export interface SnapshotPaths {
  dbPath: string;
  allowlistPath: string;
  gatewayUrl: string;
  /** The add-onecli skill's versions.json, which pins the gateway version. */
  pinPath: string;
  /** The folder holding the env file. */
  projectRoot: string;
  outDir: string;
}

/** Writes `<outDir>/<UTC date>.json` and `<outDir>/latest.json`, each by rename; returns the dated path. */
export async function writeSnapshot(paths: SnapshotPaths, now: Date): Promise<string> {
  const allowlist = JSON.parse(fs.readFileSync(paths.allowlistPath, 'utf-8')) as { allowedRoots: Row[] };
  const body = {
    ...readDb(paths.dbPath),
    mountAllowlistRoots: allowlist.allowedRoots.map((r) => ({
      path: field(r, 'path'),
      allowReadWrite: allowsReadWrite(r),
    })),
    envFlags: readEnvFile(ENV_FLAGS, paths.projectRoot),
    upgradeMarker: upgradeMarkerStatus(readMarker(paths.projectRoot), readCodeIdentity(paths.projectRoot)),
    ...(await readGateway(paths.gatewayUrl, envValue('ONECLI_API_KEY', paths.projectRoot))),
  };
  const pin = JSON.parse(fs.readFileSync(paths.pinPath, 'utf-8'))['onecli-gateway'];
  const text = renderSnapshot(now.toISOString(), pin, body);
  const problems = checkSnapshot(JSON.parse(text));
  if (problems.length > 0) throw new Error(`snapshot refused, nothing written:\n${problems.join('\n')}`);

  const dated = path.join(paths.outDir, `${now.toISOString().slice(0, 10)}.json`);
  for (const file of [dated, path.join(paths.outDir, 'latest.json')]) {
    fs.writeFileSync(`${file}.tmp`, text);
    fs.renameSync(`${file}.tmp`, file);
  }
  return dated;
}
