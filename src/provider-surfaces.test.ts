import { execFileSync, spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_ROOT = `${process.env.TEST_TMP}/nanoclaw-provider-surfaces-test`;
const GROUPS_DIR = path.join(TEST_ROOT, 'groups');
const DATA_DIR = path.join(TEST_ROOT, 'data');

vi.mock('./config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./config.js')>()),
  DATA_DIR: `${process.env.TEST_TMP}/nanoclaw-provider-surfaces-test/data`,
  GROUPS_DIR: `${process.env.TEST_TMP}/nanoclaw-provider-surfaces-test/groups`,
}));

vi.mock('./log.js', () => ({
  log: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  },
}));
vi.mock('./modules/mount-security/index.js', () => ({
  validateAdditionalMounts: vi.fn((mounts) =>
    mounts.map((mount: { hostPath: string; containerPath?: string; readonly?: boolean }) => ({
      hostPath: mount.hostPath,
      containerPath: `/workspace/extra/${mount.containerPath ?? path.basename(mount.hostPath)}`,
      readonly: mount.readonly ?? true,
    })),
  ),
}));

import { buildMounts, resolveProviderContribution } from './container-runner.js';
import { closeDb, createAgentGroup, initTestDb, runMigrations } from './db/index.js';
import { ensureContainerConfig } from './db/container-configs.js';
import { initGroupFilesystem } from './group-init.js';
import { PERSONA_PREPEND_FILE } from './group-persona.js';
import { log } from './log.js';
import { CLAUDE_DEFAULT_SETTINGS } from './migrate-claude-memory-settings.js';
import {
  initializeProviderGroupSurfaces,
  protectedProviderDocumentSourcePaths,
  realizeProviderSpawnSurfaces,
} from './provider-contracts/realize.js';
import {
  PROVIDER_HOST_CONTRACT_SEAM_VERSION,
  registerProviderHostContract,
  type ProviderHostContract,
} from './provider-contracts/registry.js';
import { registerProviderContainerConfig } from './providers/provider-container-registry.js';
import { projectDocDir } from './session-manager.js';
import type { ContainerConfig } from './container-config.js';
import type { AgentGroup, Session } from './types.js';

// A provider that declares (at registration) that it owns its agent surfaces.
// Registered once — the registry is module-global and rejects duplicates.
registerProviderContainerConfig('surfaces-test-provider', () => ({}), { providesAgentSurfaces: true });
const oldPayloadContribution = vi.fn(() => ({ env: { COMPAT: 'legacy' } }));
registerProviderContainerConfig('old-payload-provider', oldPayloadContribution, { providesAgentSurfaces: true });
const currentPayloadContribution = vi.fn((ctx: { groupDir: string }) => ({
  env: { COMPAT: 'current' },
  mounts: [{ hostPath: ctx.groupDir, containerPath: '/home/node/.codex', readonly: false }],
}));
registerProviderContainerConfig('ordered-mount-provider', currentPayloadContribution, {
  providesAgentSurfaces: true,
});
registerProviderHostContract('ordered-mount-provider', {
  seamVersion: PROVIDER_HOST_CONTRACT_SEAM_VERSION,
  projectDocument: {
    fileName: 'AGENTS.md',
    containerPath: '/workspace/agent/AGENTS.md',
    mountClass: 'allowlisted-extra',
  },
  stateVolumes: [
    {
      id: 'ordered-state',
      directory: '.ordered-state',
      containerPath: '/home/node/.codex',
      scope: 'group',
      mode: 'rw',
      mountClass: 'allowlisted-extra',
    },
  ],
  skillBackings: [
    {
      id: 'ordered-skills',
      location: { kind: 'state-volume', volumeId: 'ordered-state', subdirectory: '' },
      skillsSubdirectory: 'skills',
      conflictDiagnostics: 'silent',
      templateCopies: 'in-place',
    },
  ],
  skillViews: [
    {
      backingId: 'ordered-skills',
      containerPath: '/workspace/agent/.agents',
      mode: 'ro',
      mountClass: 'allowlisted-extra',
    },
    {
      backingId: 'ordered-skills',
      containerPath: '/home/node/.agents',
      mode: 'ro',
      mountClass: 'allowlisted-extra',
    },
  ],
  files: [],
  commands: { nativeAdmin: [], nativeFiltered: [] },
});

registerProviderHostContract('partial-install-provider', {
  seamVersion: PROVIDER_HOST_CONTRACT_SEAM_VERSION,
  projectDocument: {
    fileName: 'AGENTS.md',
    containerPath: '/workspace/agent/AGENTS.md',
    mountClass: 'group-state',
  },
  stateVolumes: [],
  skillBackings: [],
  skillViews: [],
  files: [],
  legacyHostAdapter: 'required',
  commands: { nativeAdmin: [], nativeFiltered: [] },
});

function group(id: string, folder: string): AgentGroup {
  return { id, name: folder, folder, agent_provider: null, created_at: new Date().toISOString() } as AgentGroup;
}

function session(id: string, agentGroupId: string): Session {
  return { id, agent_group_id: agentGroupId } as Session;
}

function containerConfig(): ContainerConfig {
  return { mcpServers: {}, packages: { apt: [], npm: [] }, additionalMounts: [], skills: [] };
}

beforeEach(async () => {
  vi.clearAllMocks();
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  fs.mkdirSync(TEST_ROOT, { recursive: true });
  await runMigrations(await initTestDb());
});

afterEach(async () => {
  await closeDb();
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

describe('initGroupFilesystem agent surfaces', () => {
  it('stages provider-neutral instructions and default Claude support files', async () => {
    const ag = group('ag-default', 'default-group');
    await createAgentGroup(ag);

    await initGroupFilesystem(ag, { instructions: 'hello' });

    const groupDir = path.join(GROUPS_DIR, ag.folder);
    const claudeDir = path.join(DATA_DIR, 'v2-sessions', ag.id, '.claude-shared');
    expect(fs.readFileSync(path.join(groupDir, PERSONA_PREPEND_FILE), 'utf-8')).toBe('hello\n');
    expect(fs.existsSync(path.join(groupDir, 'CLAUDE.local.md'))).toBe(false);
    expect(fs.existsSync(path.join(groupDir, 'memory'))).toBe(false);
    expect(fs.existsSync(path.join(claudeDir, 'settings.json'))).toBe(true);
    expect(fs.existsSync(path.join(claudeDir, 'skills'))).toBe(true);
    const settings = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf-8'));
    expect(settings.autoMemoryEnabled).toBe(false);
    expect(settings.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
    expect(settings.hooks.SessionStart).toBeUndefined();
    // A group with no project settings folder is the common case: nothing to report.
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('disables native Claude memory in existing settings without clobbering other values', async () => {
    const ag = group('ag-existing-claude', 'existing-claude-group');
    await createAgentGroup(ag);
    await initGroupFilesystem(ag);

    const settingsFile = path.join(DATA_DIR, 'v2-sessions', ag.id, '.claude-shared', 'settings.json');
    const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf-8'));
    settings.autoMemoryEnabled = true;
    settings.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '0';
    settings.customValue = 'preserved';
    settings.env.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD = '1';
    settings.hooks.SessionStart = [
      { matcher: 'resume', hooks: [{ type: 'command', command: 'custom-resume' }] },
      { matcher: '.*', hooks: [{ type: 'command', command: 'bun /app/src/memory-hook.ts' }] },
      { matcher: 'startup|clear|compact', hooks: [{ type: 'command', command: 'bun /app/src/memory/hook.ts' }] },
    ];
    fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2) + '\n');

    await initGroupFilesystem(ag);

    const reconciled = JSON.parse(fs.readFileSync(settingsFile, 'utf-8'));
    expect(reconciled.autoMemoryEnabled).toBe(false);
    expect(reconciled.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
    expect(reconciled.env).not.toHaveProperty('CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD');
    expect(reconciled.customValue).toBe('preserved');
    expect(reconciled.hooks.SessionStart).toEqual([
      { matcher: 'resume', hooks: [{ type: 'command', command: 'custom-resume' }] },
    ]);
    expect(JSON.stringify(reconciled.hooks.PreCompact)).toContain('compact-instructions.ts');
  });

  it.each([
    ['missing', undefined, 'default'],
    ['set by the seat', 'Explanatory', 'Explanatory'],
  ])('seeds the output style only when it is %s', async (_label, outputStyle, expected) => {
    const ag = group('ag-output-style', 'output-style-group');
    await createAgentGroup(ag);
    await initGroupFilesystem(ag);
    const settingsFile = path.join(DATA_DIR, 'v2-sessions', ag.id, '.claude-shared', 'settings.json');
    const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf-8'));
    settings.outputStyle = outputStyle;
    fs.writeFileSync(settingsFile, JSON.stringify(settings));

    await initGroupFilesystem(ag);

    expect(JSON.parse(fs.readFileSync(settingsFile, 'utf-8')).outputStyle).toBe(expected);
  });

  describe('a settings file the next start cannot use', () => {
    // `.claude-shared` and the group folder are the container's read-write
    // mounts: any name under them may hold anything by the next spawn.
    const quarantine = (agId: string) => path.join(DATA_DIR, 'settings-quarantine', agId);
    const plant: Record<string, (file: string) => void> = {
      'malformed JSON': (file) => fs.writeFileSync(file, '{"hooks":'),
      'a non-object root': (file) => fs.writeFileSync(file, '[]\n'),
      'an object of over 1 MB': (file) => fs.writeFileSync(file, JSON.stringify({ pad: 'x'.repeat(1024 * 1024) })),
      'a symlink to a host file': (file) => fs.symlinkSync(path.join(TEST_ROOT, 'host-settings.json'), file),
      'a FIFO': (file) => execFileSync('mkfifo', [file]),
    };

    it.each(Object.keys(plant))('moves the user file aside and writes the template for %s', async (label) => {
      const ag = group(`ag-heal-${label.replaceAll(' ', '-')}`, `heal-${label.replaceAll(' ', '-')}`);
      await createAgentGroup(ag);
      await initGroupFilesystem(ag);
      const settingsFile = path.join(DATA_DIR, 'v2-sessions', ag.id, '.claude-shared', 'settings.json');
      fs.writeFileSync(path.join(TEST_ROOT, 'host-settings.json'), 'host');
      fs.rmSync(settingsFile);
      plant[label](settingsFile);

      await initGroupFilesystem(ag); // next spawn

      expect(fs.lstatSync(settingsFile).isFile()).toBe(true);
      expect(fs.readFileSync(settingsFile, 'utf-8')).toBe(CLAUDE_DEFAULT_SETTINGS);
      expect(fs.readFileSync(path.join(TEST_ROOT, 'host-settings.json'), 'utf-8')).toBe('host');
      expect(fs.readdirSync(quarantine(ag.id))).toHaveLength(1);
      expect(log.warn).toHaveBeenCalledWith(
        'Settings file moved aside',
        expect.objectContaining({ path: settingsFile }),
      );
    });

    it.each(
      ['settings.json', 'settings.local.json'].flatMap((name) => Object.keys(plant).map((label) => [name, label])),
    )('moves an unusable project %s aside and writes nothing in its place: %s', async (name, label) => {
      const id = `${name}-${label}`.replaceAll(/[^a-z0-9]+/gi, '-');
      const ag = group(`ag-project-${id}`, `project-${id}`);
      await createAgentGroup(ag);
      const projectFile = path.join(GROUPS_DIR, ag.folder, '.claude', name);
      fs.mkdirSync(path.dirname(projectFile), { recursive: true });
      fs.writeFileSync(path.join(TEST_ROOT, 'host-settings.json'), 'host');
      plant[label](projectFile);

      await initGroupFilesystem(ag);

      expect(fs.lstatSync(projectFile, { throwIfNoEntry: false })).toBeUndefined();
      expect(fs.readFileSync(path.join(TEST_ROOT, 'host-settings.json'), 'utf-8')).toBe('host');
      expect(fs.readdirSync(quarantine(ag.id))).toHaveLength(1);
      expect(log.warn).toHaveBeenCalledWith(
        'Settings file moved aside',
        expect.objectContaining({ path: projectFile }),
      );
    });

    it('moves a project settings folder that is not a real directory aside, never following it', async () => {
      const ag = group('ag-project-link', 'project-link');
      await createAgentGroup(ag);
      const elsewhere = path.join(TEST_ROOT, 'elsewhere');
      fs.mkdirSync(elsewhere, { recursive: true });
      fs.writeFileSync(path.join(elsewhere, 'settings.json'), '{"hooks":');
      fs.mkdirSync(path.join(GROUPS_DIR, ag.folder), { recursive: true });
      fs.symlinkSync(elsewhere, path.join(GROUPS_DIR, ag.folder, '.claude'));

      await initGroupFilesystem(ag);

      expect(fs.lstatSync(path.join(GROUPS_DIR, ag.folder, '.claude'), { throwIfNoEntry: false })).toBeUndefined();
      expect(fs.readFileSync(path.join(elsewhere, 'settings.json'), 'utf-8')).toBe('{"hooks":');
      expect(fs.readdirSync(quarantine(ag.id))).toHaveLength(1);
    });

    it('leaves a project settings file holding a JSON object in place', async () => {
      const ag = group('ag-project-valid', 'project-valid');
      await createAgentGroup(ag);
      const projectFile = path.join(GROUPS_DIR, ag.folder, '.claude', 'settings.json');
      fs.mkdirSync(path.dirname(projectFile), { recursive: true });
      fs.writeFileSync(projectFile, '{"hooks":{}}');

      await initGroupFilesystem(ag);

      expect(fs.readFileSync(projectFile, 'utf-8')).toBe('{"hooks":{}}');
      expect(fs.existsSync(quarantine(ag.id))).toBe(false);
    });
  });

  it('stages the same provider-neutral instructions for a provider with its own surfaces', async () => {
    const ag = group('ag-surfy', 'surfy-group');
    await createAgentGroup(ag);

    await initGroupFilesystem(ag, { instructions: 'hello', provider: 'surfaces-test-provider' });

    const groupDir = path.join(GROUPS_DIR, ag.folder);
    const sessionRoot = path.join(DATA_DIR, 'v2-sessions', ag.id);
    expect(fs.existsSync(groupDir)).toBe(true);
    expect(fs.existsSync(path.join(groupDir, 'CLAUDE.local.md'))).toBe(false);
    expect(fs.existsSync(path.join(groupDir, 'memory'))).toBe(false);
    expect(fs.readFileSync(path.join(groupDir, PERSONA_PREPEND_FILE), 'utf-8')).toBe('hello\n');
    expect(fs.existsSync(path.join(sessionRoot, '.claude-shared'))).toBe(false);
  });

  it('writes nothing at all for a surfaces-owning provider without instructions', async () => {
    const ag = group('ag-surfy-bare', 'surfy-bare-group');
    await createAgentGroup(ag);

    await initGroupFilesystem(ag, { provider: 'surfaces-test-provider' });

    const groupDir = path.join(GROUPS_DIR, ag.folder);
    expect(fs.existsSync(path.join(groupDir, 'CLAUDE.local.md'))).toBe(false);
    expect(fs.existsSync(path.join(groupDir, 'memory'))).toBe(false);
    expect(fs.existsSync(path.join(groupDir, PERSONA_PREPEND_FILE))).toBe(false);
  });

  it('treats an unregistered provider name as default support files without creating memory', async () => {
    const ag = group('ag-unknown', 'unknown-group');
    await createAgentGroup(ag);

    await initGroupFilesystem(ag, { provider: 'not-registered' });

    const groupDir = path.join(GROUPS_DIR, ag.folder);
    expect(fs.existsSync(path.join(groupDir, 'CLAUDE.local.md'))).toBe(false);
    expect(fs.existsSync(path.join(groupDir, 'memory'))).toBe(false);
  });
});

describe('initGroupFilesystem legacy seed isolation', () => {
  it('leaves .seed.md untouched for the manual migration workflow', async () => {
    const ag = group('ag-seed', 'seed-group');
    await createAgentGroup(ag);
    const groupDir = path.join(GROUPS_DIR, ag.folder);
    fs.mkdirSync(groupDir, { recursive: true });
    fs.writeFileSync(path.join(groupDir, '.seed.md'), 'seeded identity\n');

    await initGroupFilesystem(ag, {});

    expect(fs.readFileSync(path.join(groupDir, '.seed.md'), 'utf-8')).toBe('seeded identity\n');
    expect(fs.existsSync(path.join(groupDir, PERSONA_PREPEND_FILE))).toBe(false);
    expect(fs.existsSync(path.join(groupDir, 'CLAUDE.local.md'))).toBe(false);
    expect(fs.existsSync(path.join(groupDir, 'memory'))).toBe(false);
  });
});

describe('buildMounts agent surfaces', () => {
  it('fails fast when a declared provider requires a missing legacy adapter', async () => {
    const ag = group('ag-partial-install', 'partial-install');
    await expect(
      resolveProviderContribution(session('partial-session', ag.id), ag, {
        ...containerConfig(),
        provider: 'partial-install-provider',
      }),
    ).rejects.toThrow("Provider 'partial-install-provider' host contract requires a legacy host adapter");
  });

  it('runs an undeclared old payload exactly once on new core', async () => {
    const ag = group('ag-old-payload', 'old-payload');
    const sess = session('old-session', ag.id);
    const resolved = await resolveProviderContribution(sess, ag, {
      ...containerConfig(),
      provider: 'old-payload-provider',
    });

    expect(oldPayloadContribution).toHaveBeenCalledOnce();
    expect(resolved).toMatchObject({
      provider: 'old-payload-provider',
      contribution: { env: { COMPAT: 'legacy' } },
    });
    expect(resolved.surfaces).toBeUndefined();
  });

  it('realizes declared Claude surfaces identically to the legacy default path', async () => {
    const declared = group('ag-declared-claude', 'declared-claude');
    const legacy = group('ag-legacy-default', 'legacy-default');
    await createAgentGroup(declared);
    await createAgentGroup(legacy);
    await ensureContainerConfig(declared.id);
    await ensureContainerConfig(legacy.id);
    await initGroupFilesystem(declared, { provider: 'claude' });
    await initGroupFilesystem(legacy, { provider: 'not-registered' });

    const config = { ...containerConfig(), skills: ['welcome'] };
    const declaredMounts = await buildMounts(declared, session('declared-session', declared.id), config, 'claude', {});
    const legacyMounts = await buildMounts(legacy, session('legacy-session', legacy.id), config, 'not-registered', {});
    const normalize = (value: string): string =>
      value
        .replaceAll(declared.id, '<group>')
        .replaceAll(legacy.id, '<group>')
        .replaceAll(declared.folder, '<folder>')
        .replaceAll(legacy.folder, '<folder>')
        .replaceAll('declared-session', '<session>')
        .replaceAll('legacy-session', '<session>');
    const normalizeMounts = (mounts: typeof declaredMounts) =>
      mounts.map((mount) => ({ ...mount, hostPath: normalize(mount.hostPath), scope: normalize(mount.scope ?? '') }));

    expect(normalizeMounts(declaredMounts)).toEqual(normalizeMounts(legacyMounts));
    expect(fs.readFileSync(path.join(projectDocDir(declared.id, 'declared-session'), 'CLAUDE.md'), 'utf-8')).toBe(
      fs.readFileSync(path.join(projectDocDir(legacy.id, 'legacy-session'), 'CLAUDE.md'), 'utf-8'),
    );

    for (const ag of [declared, legacy]) {
      const state = path.join(DATA_DIR, 'v2-sessions', ag.id, '.claude-shared');
      expect(fs.readFileSync(path.join(state, 'settings.json'), 'utf-8')).toBe(
        fs.readFileSync(path.join(DATA_DIR, 'v2-sessions', declared.id, '.claude-shared', 'settings.json'), 'utf-8'),
      );
      expect(fs.lstatSync(path.join(state, 'skills', 'welcome')).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(path.join(state, 'skills', 'welcome'))).toBe('/app/skills/welcome');
    }
  });

  it('refuses a symlinked .claude-shared/skills directory exactly as the legacy path does', async () => {
    const declared = group('ag-declared-symlink', 'declared-symlink');
    const legacy = group('ag-legacy-symlink', 'legacy-symlink');
    await createAgentGroup(declared);
    await createAgentGroup(legacy);
    await ensureContainerConfig(declared.id);
    await ensureContainerConfig(legacy.id);
    await initGroupFilesystem(declared, { provider: 'claude' });
    await initGroupFilesystem(legacy, { provider: 'not-registered' });

    // A symlink in place of the skills directory. The container can write
    // there, so the host cannot tell an operator's link from an agent's.
    const relocated = new Map<string, string>();
    for (const ag of [declared, legacy]) {
      const skills = path.join(DATA_DIR, 'v2-sessions', ag.id, '.claude-shared', 'skills');
      const target = path.join(TEST_ROOT, 'relocated', ag.id, 'skills');
      fs.rmSync(skills, { recursive: true, force: true });
      fs.mkdirSync(target, { recursive: true });
      fs.symlinkSync(target, skills);
      relocated.set(ag.id, target);
    }

    const config = { ...containerConfig(), skills: ['welcome'] };
    const declaredMounts = await buildMounts(declared, session('declared-session', declared.id), config, 'claude', {});
    const legacyMounts = await buildMounts(legacy, session('legacy-session', legacy.id), config, 'not-registered', {});
    const normalize = (value: string): string =>
      value
        .replaceAll(declared.id, '<group>')
        .replaceAll(legacy.id, '<group>')
        .replaceAll(declared.folder, '<folder>')
        .replaceAll(legacy.folder, '<folder>')
        .replaceAll('declared-session', '<session>')
        .replaceAll('legacy-session', '<session>');
    const normalizeMounts = (mounts: typeof declaredMounts) =>
      mounts.map((mount) => ({ ...mount, hostPath: normalize(mount.hostPath), scope: normalize(mount.scope ?? '') }));

    expect(normalizeMounts(declaredMounts)).toEqual(normalizeMounts(legacyMounts));
    for (const ag of [declared, legacy]) {
      const skills = path.join(DATA_DIR, 'v2-sessions', ag.id, '.claude-shared', 'skills');
      expect(fs.lstatSync(skills).isSymbolicLink()).toBe(true);
      // Nothing was written through the symlink.
      expect(fs.readdirSync(relocated.get(ag.id)!)).toEqual([]);
    }
    expect(log.warn).toHaveBeenCalledWith(
      'Shared skills not synced: unsafe skills directory',
      expect.objectContaining({ path: expect.stringContaining('skills') }),
    );
  });

  it('materializes the Claude surface access contract', async () => {
    const ag = group('ag-mounts-default', 'mounts-default');
    await createAgentGroup(ag);
    await ensureContainerConfig(ag.id);
    await initGroupFilesystem(ag, {});

    const mounts = await buildMounts(ag, session('s1', ag.id), containerConfig(), 'claude', {});

    const byContainerPath = new Map(mounts.map((m) => [m.containerPath, m]));
    expect(byContainerPath.get('/workspace/agent/CLAUDE.md')).toMatchObject({
      hostPath: path.join(projectDocDir(ag.id, 's1'), 'CLAUDE.md'),
      readonly: true,
    });
    expect(byContainerPath.get('/home/node/.claude')).toMatchObject({
      hostPath: path.join(DATA_DIR, 'v2-sessions', ag.id, '.claude-shared'),
      readonly: false,
    });
    expect(
      mounts
        .filter((mount) => ['/workspace/agent/CLAUDE.md', '/home/node/.claude'].includes(mount.containerPath))
        .map((mount) => mount.containerPath),
    ).toEqual(['/workspace/agent/CLAUDE.md', '/home/node/.claude']);
    // Composer ran: the generated project doc exists on disk.
    expect(fs.existsSync(path.join(projectDocDir(ag.id, 's1'), 'CLAUDE.md'))).toBe(true);
  });

  // The order wakeContainer uses: compose in resolveProviderContribution, then
  // buildMounts with the realized surfaces, so buildMounts composes nothing.
  async function spawnMounts(ag: AgentGroup, sessionId: string) {
    const sess = session(sessionId, ag.id);
    const resolved = await resolveProviderContribution(sess, ag, containerConfig());
    return buildMounts(ag, sess, containerConfig(), resolved.provider, resolved.contribution, resolved.surfaces);
  }

  // Each live container's read-only bind sits on the group's CLAUDE.md. A
  // rename over that file from the host detaches the bind in every other live
  // container of the group, leaving the file writable through the group mount.
  it('composes for a second session without replacing the group file or the first session file', async () => {
    const ag = group('ag-doc-second-spawn', 'doc-second-spawn');
    await createAgentGroup(ag);
    await ensureContainerConfig(ag.id);
    await initGroupFilesystem(ag, {});
    const groupDir = path.join(GROUPS_DIR, ag.folder);
    const groupFile = path.join(groupDir, 'CLAUDE.md');
    // A live group's file still holds the text the old code last composed into it.
    fs.writeFileSync(groupFile, 'composed before this change\n');
    const read = (file: string) => ({ inode: fs.statSync(file).ino, bytes: fs.readFileSync(file) });
    const groupBefore = read(groupFile);

    const first = await spawnMounts(ag, 'session-a');
    const firstDoc = first.find((m) => m.containerPath === '/workspace/agent/CLAUDE.md')!.hostPath;
    const firstBefore = read(firstDoc);
    await spawnMounts(ag, 'session-b');

    expect(read(groupFile)).toEqual(groupBefore);
    expect(read(firstDoc)).toEqual(firstBefore);
    expect(fs.readdirSync(groupDir).filter((name) => name.includes('.tmp-'))).toEqual([]);
  });

  // A container whose provider binds a different file name sees this one as a
  // plain path on its read-write group mount, so its seat can replace it.
  it.each([
    ['symlink', (file: string, target: string) => fs.symlinkSync(target, file)],
    [
      'folder',
      (file: string) => {
        fs.mkdirSync(file);
        fs.writeFileSync(path.join(file, 'note.md'), 'a seat file\n');
      },
    ],
  ])('spawns over a %s planted at the mount point without touching what it points at', async (kind, plant) => {
    const ag = group(`ag-doc-planted-${kind}`, `doc-planted-${kind}`);
    await createAgentGroup(ag);
    await ensureContainerConfig(ag.id);
    await initGroupFilesystem(ag, {});
    const target = path.join(TEST_ROOT, `planted-target-${kind}`);
    fs.writeFileSync(target, 'not the group file\n');
    const groupFile = path.join(GROUPS_DIR, ag.folder, 'CLAUDE.md');
    plant(groupFile, target);

    await spawnMounts(ag, 's1');

    expect(fs.lstatSync(groupFile).isFile()).toBe(true);
    expect(fs.readFileSync(target, 'utf-8')).toBe('not the group file\n');
    expect(log.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ path: groupFile }));
  });

  // Every spawn would fail the same way, so the failure is a configuration error, logged at error level.
  it('refuses the spawn as invalid when a planted folder cannot be removed', async () => {
    const ag = group('ag-doc-stuck', 'doc-stuck');
    await createAgentGroup(ag);
    await ensureContainerConfig(ag.id);
    await initGroupFilesystem(ag, {});
    const locked = path.join(GROUPS_DIR, ag.folder, 'CLAUDE.md', 'locked');
    fs.mkdirSync(locked, { recursive: true });
    fs.writeFileSync(path.join(locked, 'note.md'), 'a seat file\n');
    fs.chmodSync(locked, 0o555);
    try {
      await expect(spawnMounts(ag, 's1')).rejects.toMatchObject({ kind: 'spec-invalid' });
    } finally {
      fs.chmodSync(locked, 0o755);
    }
  });

  // The seat runs while the host spawns, so it can plant a symlink again
  // between the removal and the create; the host must not follow it.
  it('refuses a symlink planted between removing the old entry and creating the mount point', async () => {
    const ag = group('ag-doc-race', 'doc-race');
    await createAgentGroup(ag);
    await ensureContainerConfig(ag.id);
    await initGroupFilesystem(ag, {});
    const groupFile = path.join(GROUPS_DIR, ag.folder, 'CLAUDE.md');
    const target = path.join(TEST_ROOT, 'race-target');
    fs.mkdirSync(groupFile);
    const rmSync = fs.rmSync;
    const spy = vi.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
      rmSync(file, options);
      fs.symlinkSync(target, file);
    });
    try {
      await expect(spawnMounts(ag, 's1')).rejects.toMatchObject({ kind: 'spec-invalid' });
    } finally {
      spy.mockRestore();
    }
    expect(fs.existsSync(target)).toBe(false);
  });

  it('spawns over a read-only file at the mount point without replacing it', async () => {
    const ag = group('ag-doc-readonly', 'doc-readonly');
    await createAgentGroup(ag);
    await ensureContainerConfig(ag.id);
    await initGroupFilesystem(ag, {});
    const groupFile = path.join(GROUPS_DIR, ag.folder, 'CLAUDE.md');
    fs.writeFileSync(groupFile, 'composed before this change\n');
    fs.chmodSync(groupFile, 0o444);
    const inode = fs.statSync(groupFile).ino;

    await spawnMounts(ag, 's1');

    expect(fs.statSync(groupFile).ino).toBe(inode);
  });

  it('binds the composed document from a file no read-write mount reaches', async () => {
    const ag = group('ag-doc-reach', 'doc-reach');
    await createAgentGroup(ag);
    await ensureContainerConfig(ag.id);
    await initGroupFilesystem(ag, {});

    const mounts = await spawnMounts(ag, 's1');

    const doc = mounts.find((m) => m.containerPath === '/workspace/agent/CLAUDE.md')!;
    expect(doc.readonly).toBe(true);
    for (const rw of mounts.filter((m) => !m.readonly)) {
      expect(path.relative(rw.hostPath, doc.hostPath), `${doc.hostPath} is under ${rw.hostPath}`).toMatch(/^\.\./);
    }
  });

  it('suppresses the default surfaces and keeps contributed mounts for a surfaces-providing provider', async () => {
    const ag = group('ag-mounts-surfy', 'mounts-surfy');
    await createAgentGroup(ag);
    await ensureContainerConfig(ag.id);
    await initGroupFilesystem(ag, { provider: 'surfaces-test-provider' });

    const contributed = {
      mounts: [
        {
          hostPath: path.join(GROUPS_DIR, ag.folder),
          containerPath: '/workspace/agent/OWN-DOC.md',
          readonly: true,
        },
      ],
    };
    const config = containerConfig();
    config.additionalMounts = [{ hostPath: path.join(GROUPS_DIR, ag.folder), containerPath: 'operator' }];
    const mounts = await buildMounts(ag, session('s2', ag.id), config, 'surfaces-test-provider', contributed);

    const containerPaths = mounts.map((m) => m.containerPath);
    expect(containerPaths).not.toContain('/home/node/.claude');
    expect(containerPaths).not.toContain('/workspace/agent/CLAUDE.md');
    // Composer did NOT run for this group.
    expect(fs.existsSync(projectDocDir(ag.id, 's2'))).toBe(false);
    // Core mounts and the provider's own contribution are intact.
    expect(containerPaths).toContain('/workspace');
    expect(containerPaths).toContain('/workspace/agent');
    expect(containerPaths).toContain('/app/src');
    expect(containerPaths).toContain('/workspace/agent/OWN-DOC.md');
    expect(containerPaths.slice(-2)).toEqual(['/workspace/extra/operator', '/workspace/agent/OWN-DOC.md']);
  });

  it('keeps declared allowlisted surfaces at the former provider slot in derived resource order', async () => {
    const ag = group('ag-ordered-mounts', 'ordered-mounts');
    await createAgentGroup(ag);
    await initGroupFilesystem(ag, { provider: 'ordered-mount-provider' });

    const config = containerConfig();
    config.additionalMounts = [{ hostPath: path.join(GROUPS_DIR, ag.folder), containerPath: 'operator' }];
    const sess = session('ordered-mount-session', ag.id);
    const resolved = await resolveProviderContribution(sess, ag, {
      ...config,
      provider: 'ordered-mount-provider',
    });
    const mounts = await buildMounts(ag, sess, config, resolved.provider, resolved.contribution, resolved.surfaces);

    const containerPaths = mounts.map((mount) => mount.containerPath);
    expect(resolved.contribution).toEqual({ env: { COMPAT: 'current' } });
    expect(currentPayloadContribution).toHaveBeenCalledWith(
      expect.objectContaining({ coreOwnsProviderSurfaces: true }),
    );
    expect(new Set(containerPaths).size).toBe(containerPaths.length);
    expect(containerPaths).toEqual([
      '/workspace',
      '/mailbox',
      '/app/.nanoclaw-session.json',
      '/workspace/agent',
      '/workspace/agent/plugins',
      '/app/src',
      '/app/skills',
      '/workspace/extra/operator',
      '/home/node/.codex',
      '/workspace/agent/.agents',
      '/home/node/.agents',
      '/workspace/agent/AGENTS.md',
    ]);
  });
});

describe('derived provider spawn surfaces', () => {
  function backingContract(backing?: ProviderHostContract['skillBackings'][number]): ProviderHostContract {
    return {
      seamVersion: PROVIDER_HOST_CONTRACT_SEAM_VERSION,
      projectDocument: {
        fileName: 'AGENTS.md',
        containerPath: '/workspace/agent/AGENTS.md',
        mountClass: 'group-state',
      },
      stateVolumes: [],
      skillBackings: backing ? [backing] : [],
      skillViews: [],
      files: [],
      commands: { nativeAdmin: [], nativeFiltered: [] },
    };
  }

  it('derives spawn work before composing the project document', async () => {
    const contract: ProviderHostContract = {
      seamVersion: PROVIDER_HOST_CONTRACT_SEAM_VERSION,
      projectDocument: {
        fileName: 'AGENTS.md',
        containerPath: '/workspace/agent/AGENTS.md',
        mountClass: 'group-state',
      },
      stateVolumes: [
        {
          id: 'state',
          directory: '.state',
          containerPath: '/state',
          scope: 'session',
          mode: 'rw',
          mountClass: 'group-state',
        },
      ],
      skillBackings: [
        {
          id: 'skills',
          location: { kind: 'group-directory', directory: '.agents', subdirectory: '' },
          skillsSubdirectory: 'skills',
          conflictDiagnostics: 'silent',
          templateCopies: 'in-place',
        },
      ],
      skillViews: [],
      files: [
        {
          id: 'auth',
          volumeId: 'state',
          relativePath: 'auth.json',
          prepare: { operation: 'append-open-close', when: 'every-spawn' },
        },
      ],
      legacyHostAdapter: 'required',
      commands: { nativeAdmin: [], nativeFiltered: [] },
    };
    const groupDir = path.join(GROUPS_DIR, 'ordered-group');
    const sessionDirectory = path.join(DATA_DIR, 'v2-sessions', 'ordered-session');
    const legacyOverlay = vi.fn(async () => ({}));

    await expect(
      realizeProviderSpawnSurfaces('ordered', contract, 'ordered-group', groupDir, sessionDirectory, [], {
        legacyOverlay,
        composeProjectDocument: async () => {
          throw new Error('compose failed');
        },
      }),
    ).rejects.toThrow('compose failed');

    expect(fs.existsSync(path.join(sessionDirectory, '.state', 'auth.json'))).toBe(true);
    expect(fs.existsSync(path.join(groupDir, '.agents', 'skills'))).toBe(true);
    expect(legacyOverlay).toHaveBeenCalledOnce();
  });

  function appendOpenCloseContract(): ProviderHostContract {
    return {
      ...backingContract(),
      stateVolumes: [
        {
          id: 'state',
          directory: '.state',
          containerPath: '/state',
          scope: 'session',
          mode: 'rw',
          mountClass: 'group-state',
        },
      ],
      files: [
        {
          id: 'auth',
          volumeId: 'state',
          relativePath: 'auth.json',
          prepare: { operation: 'append-open-close', when: 'every-spawn' },
        },
      ],
    };
  }

  /** The refusal must name the file and say how to clear it. */
  function notRegularFileMessage(file: string): RegExp {
    const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`${escaped} is not a regular file.*remove it`);
  }

  it('refuses a FIFO planted at an append-open-close file without blocking', () => {
    const sessionDirectory = path.join(DATA_DIR, 'v2-sessions', 'fifo-session');
    const fifo = path.join(sessionDirectory, '.state', 'auth.json');
    fs.mkdirSync(path.dirname(fifo), { recursive: true });
    execFileSync('mkfifo', [fifo]);
    // Run in a child with a timeout: a blocking open would hang this worker
    // instead of failing the test.
    const source = `
      const { realizeProviderSpawnSurfaces } = await import('./src/provider-contracts/realize.ts');
      const [contract, groupDir, sessionDirectory] = process.argv.slice(1);
      try {
        await realizeProviderSpawnSurfaces('fifo', JSON.parse(contract), 'fifo-group', groupDir, sessionDirectory, [], {
          legacyOverlay: async () => ({}),
          composeProjectDocument: async () => {},
        });
        console.log('outcome=resolved');
      } catch (err) {
        console.log('outcome=' + err.message);
      }
    `;
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '--eval',
        source,
        JSON.stringify(appendOpenCloseContract()),
        path.join(GROUPS_DIR, 'fifo-group'),
        sessionDirectory,
      ],
      { cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8', timeout: 15_000 },
    );
    expect(result.signal, 'prepareSpawnFile blocked on a FIFO').toBeNull();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(notRegularFileMessage(fifo));
  }, 30_000);

  it('refuses a FIFO at an append-open-close file even while something reads it', async () => {
    const sessionDirectory = path.join(DATA_DIR, 'v2-sessions', 'read-fifo-session');
    const fifo = path.join(sessionDirectory, '.state', 'auth.json');
    fs.mkdirSync(path.dirname(fifo), { recursive: true });
    execFileSync('mkfifo', [fifo]);
    // With a reader present the host's write-open returns at once, so this
    // runs in-process; only the regular-file check can refuse the FIFO.
    const reader = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      await expect(
        realizeProviderSpawnSurfaces(
          'fifo',
          appendOpenCloseContract(),
          'fifo-group',
          path.join(GROUPS_DIR, 'fifo-group'),
          sessionDirectory,
          [],
          { legacyOverlay: async () => ({}), composeProjectDocument: async () => {} },
        ),
      ).rejects.toThrow(notRegularFileMessage(fifo));
    } finally {
      fs.closeSync(reader);
    }
  });

  it('names a symlink planted at an append-open-close file and leaves its target alone', async () => {
    const sessionDirectory = path.join(DATA_DIR, 'v2-sessions', 'link-session');
    const link = path.join(sessionDirectory, '.state', 'auth.json');
    const victim = path.join(TEST_ROOT, 'victim-auth.json');
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.writeFileSync(victim, 'precious\n');
    fs.symlinkSync(victim, link);

    await expect(
      realizeProviderSpawnSurfaces(
        'link',
        appendOpenCloseContract(),
        'link-group',
        path.join(GROUPS_DIR, 'link-group'),
        sessionDirectory,
        [],
        { legacyOverlay: async () => ({}), composeProjectDocument: async () => {} },
      ),
    ).rejects.toThrow(notRegularFileMessage(link));
    expect(fs.readFileSync(victim, 'utf-8')).toBe('precious\n');
  });

  it('ignores declared legacy callback mounts while retaining env', async () => {
    const realized = await realizeProviderSpawnSurfaces(
      'declared',
      backingContract(),
      'group',
      GROUPS_DIR,
      DATA_DIR,
      [],
      {
        legacyOverlay: async () => ({
          env: { COMPAT: 'yes' },
          mounts: [{ hostPath: GROUPS_DIR, containerPath: '/legacy', readonly: true }],
        }),
        composeProjectDocument: async () => {},
      },
    );
    expect(realized.contribution).toEqual({ env: { COMPAT: 'yes' } });
  });

  it('contains raw contract paths if registration validation is bypassed', async () => {
    const contract = backingContract({
      id: 'skills',
      location: { kind: 'group-directory', directory: '.agents', subdirectory: '../../escape' },
      skillsSubdirectory: 'skills',
      conflictDiagnostics: 'silent',
      templateCopies: 'in-place',
    });

    await expect(
      realizeProviderSpawnSurfaces('raw', contract, 'group', path.join(TEST_ROOT, 'safe'), DATA_DIR, [], {
        legacyOverlay: async () => ({}),
        composeProjectDocument: async () => {},
      }),
    ).rejects.toThrow(/escapes its resolved root/);
  });

  it.each([
    ['warn', true],
    ['silent', false],
  ] as const)('%s conflict diagnostics control shared-link warnings', async (policy, expectedWarning) => {
    const groupDir = path.join(TEST_ROOT, `conflict-${policy}`);
    fs.mkdirSync(path.join(groupDir, '.agents', 'skills', 'welcome'), { recursive: true });
    const contract = backingContract({
      id: 'skills',
      location: { kind: 'group-directory', directory: '.agents', subdirectory: '' },
      skillsSubdirectory: 'skills',
      conflictDiagnostics: policy,
      templateCopies: 'in-place',
    });

    await realizeProviderSpawnSurfaces('conflict', contract, 'group', groupDir, DATA_DIR, ['welcome'], {
      legacyOverlay: async () => ({}),
      composeProjectDocument: async () => {},
    });

    expect(log.warn).toHaveBeenCalledTimes(expectedWarning ? 1 : 0);
    vi.mocked(log.warn).mockClear();
  });

  it('leaves a host directory alone when a state-volume skills dir is a symlink to it', async () => {
    const hostDir = path.join(TEST_ROOT, 'host-outside-skills');
    fs.mkdirSync(hostDir, { recursive: true });
    fs.symlinkSync('/somewhere', path.join(hostDir, 'stale-link'));
    const volumeDir = path.join(DATA_DIR, 'v2-sessions', 'linked-skills', '.linked-state');
    fs.mkdirSync(volumeDir, { recursive: true });
    fs.symlinkSync(hostDir, path.join(volumeDir, 'skills'));
    const contract: ProviderHostContract = {
      ...backingContract({
        id: 'skills',
        location: { kind: 'state-volume', volumeId: 'state', subdirectory: '' },
        skillsSubdirectory: 'skills',
        conflictDiagnostics: 'warn',
        templateCopies: 'in-place',
      }),
      stateVolumes: [
        {
          id: 'state',
          directory: '.linked-state',
          containerPath: '/state',
          scope: 'group',
          mode: 'rw',
          mountClass: 'group-state',
        },
      ],
    };

    await realizeProviderSpawnSurfaces('linked', contract, 'linked-skills', GROUPS_DIR, DATA_DIR, ['welcome'], {
      legacyOverlay: async () => ({}),
      composeProjectDocument: async () => {},
    });

    expect(fs.readdirSync(hostDir)).toEqual(['stale-link']);
    vi.mocked(log.warn).mockClear();
  });

  it('refuses a session-scoped state volume whose own directory is a symlink', async () => {
    const hostDir = path.join(TEST_ROOT, 'host-outside-session');
    fs.mkdirSync(hostDir, { recursive: true });
    fs.symlinkSync('/somewhere', path.join(hostDir, 'stale-link'));
    // The session volume directory itself is swapped for a symlink — the case
    // where the anchor must be the session dir, not the volume directory.
    const sessionDirectory = path.join(DATA_DIR, 'v2-sessions', 'session-linked-vol');
    fs.mkdirSync(sessionDirectory, { recursive: true });
    fs.symlinkSync(hostDir, path.join(sessionDirectory, '.sess-state'));
    const contract: ProviderHostContract = {
      ...backingContract({
        id: 'skills',
        location: { kind: 'state-volume', volumeId: 'state', subdirectory: '' },
        skillsSubdirectory: 'skills',
        conflictDiagnostics: 'warn',
        templateCopies: 'in-place',
      }),
      stateVolumes: [
        {
          id: 'state',
          directory: '.sess-state',
          containerPath: '/state',
          scope: 'session',
          mode: 'rw',
          mountClass: 'group-state',
        },
      ],
    };

    await realizeProviderSpawnSurfaces('sesslinked', contract, 'g', GROUPS_DIR, sessionDirectory, ['welcome'], {
      legacyOverlay: async () => ({}),
      composeProjectDocument: async () => {},
    });

    expect(fs.readdirSync(hostDir)).toEqual(['stale-link']);
    expect(log.warn).toHaveBeenCalledWith(
      'Shared skills not synced: unsafe skills directory',
      expect.objectContaining({ path: expect.stringContaining('skills') }),
    );
    vi.mocked(log.warn).mockClear();
  });

  it('protects the shipped base document as a core fact, not a contract field', () => {
    // Contracts registered in this file declare other documents (AGENTS.md)
    // and none of them adds to or removes from the protected set.
    expect(protectedProviderDocumentSourcePaths('/install')).toEqual([path.join('/install', 'container', 'CLAUDE.md')]);
  });

  it('labels reconciliation from the transformer provider', () => {
    const contract: ProviderHostContract = {
      ...backingContract(),
      stateVolumes: [
        {
          id: 'state',
          directory: '.diagnostic-state',
          containerPath: '/state',
          scope: 'group',
          mode: 'rw',
          mountClass: 'group-state',
        },
      ],
      files: [
        {
          id: 'settings',
          volumeId: 'state',
          relativePath: 'settings.json',
          prepare: {
            operation: 'create-if-missing',
            when: 'group-init',
            content: '{"old":true}\n',
          },
          reconcile: {
            transformer: 'claude-settings',
            transformerProvider: 'diagnostic-source',
          },
        },
      ],
    };

    initializeProviderGroupSurfaces('consumer', contract, 'diagnostic-group', GROUPS_DIR);
    expect(initializeProviderGroupSurfaces('consumer', contract, 'diagnostic-group', GROUPS_DIR)).toContain(
      'settings.json (reconciled Diagnostic-source settings)',
    );
  });
});
