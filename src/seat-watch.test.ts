/**
 * The seat watch end to end: real spawns, sweeps and restamps against a fake
 * session driver, with each change planted the way a seat would write it. Every
 * "nothing is reported" is asserted next to a planted change on the same path.
 */
import { execFileSync, spawn as spawnProcess } from 'child_process';
import { once } from 'events';
import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { SupervisedHandle } from './drivers/session-events.js';
import type { SessionSpec } from './drivers/types.js';

const ROOT = `${process.env.TEST_TMP}/nanoclaw-test-seat-watch`;
const { prepare, settings } = vi.hoisted(() => ({
  prepare: vi.fn(),
  settings: {} as { SEAT_WATCH_LOG?: string },
}));
vi.mock('./config.js', async () => {
  const actual = await vi.importActual<typeof import('./config.js')>('./config.js');
  const root = `${process.env.TEST_TMP}/nanoclaw-test-seat-watch`;
  return {
    ...actual,
    DATA_DIR: `${root}/data`,
    GROUPS_DIR: `${root}/groups`,
    TEMPLATES_DIR: `${root}/templates`,
    TIMEZONE: 'UTC',
  };
});
vi.mock('./env.js', async () => {
  const actual = await vi.importActual<typeof import('./env.js')>('./env.js');
  return {
    ...actual,
    envValue: (key: string) => (key === 'SEAT_WATCH_LOG' ? settings.SEAT_WATCH_LOG : actual.envValue(key)),
  };
});
vi.mock('./drivers/index.js', () => {
  const driver = { kind: 'fake', listSessions: async () => [], prepare, capabilities: () => ({}) };
  return { getSessionDriver: () => driver, peekSessionDriver: () => null, isSessionEventsDriver: () => false };
});
vi.mock('./log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

import { AnchoredDir } from './anchored-dir.js';
import { isContainerRunning, killContainer, wakeContainer } from './container-runner.js';
import { ensureContainerConfig } from './db/container-configs.js';
import { closeDb, createAgentGroup, initTestDb, runMigrations } from './db/index.js';
import { getAgentGroup } from './db/agent-groups.js';
import { resetGatewayProvider } from './gateway-providers/index.js';
import { initGroupFilesystem } from './group-init.js';
import { startHostSweep, stopHostSweep } from './host-sweep.js';
import { stageGroupPersona } from './group-persona.js';
import { log } from './log.js';
import { CLAUDE_HOOK_EVENTS } from './provider-contracts/claude-hook-events.js';
import { syncSharedSkillLinks } from './provider-contracts/realize.js';
import { checkSeat, withSeatWatch } from './seat-watch.js';
import { resolveTaskSession } from './session-manager.js';
import { createAgentFromTemplate } from './templates/create-agent.js';
import { PLUGIN_SCHEMA_URL } from './templates/manifest.js';
import { restampAgentFromTemplate } from './templates/restamp.js';
import type { AgentGroup, Session } from './types.js';

let seat: AgentGroup;
let session: Session;

const home = (...names: string[]) => path.join(ROOT, 'data', 'v2-sessions', seat.id, '.claude-shared', ...names);
const group = (...names: string[]) => path.join(ROOT, 'groups', seat.folder, ...names);
const defaultLog = path.join(ROOT, 'data', 'seat-watch', 'changes.log');

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** The log's lines since the last call, without the time each starts with. */
let linesRead = 0;
function newLines(file = defaultLog): string[] {
  const all = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8').split('\n').slice(0, -1) : [];
  const fresh = all.slice(linesRead).map((line) => {
    expect(line).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d \S/);
    return line.slice('2026-01-01 00:00 '.length);
  });
  linesRead = all.length;
  return fresh;
}

async function stop(): Promise<void> {
  killContainer(session.id, 'test');
  await vi.waitFor(() => expect(isContainerRunning(session.id)).toBe(false));
}

async function spawn(): Promise<void> {
  if (isContainerRunning(session.id)) await stop();
  expect(await wakeContainer(session)).toBe(true);
}

async function useSeat(id: string): Promise<void> {
  seat = (await getAgentGroup(id))!;
  session = (await resolveTaskSession(id, 'watch')).session;
}

beforeEach(async () => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  linesRead = 0;
  delete settings.SEAT_WATCH_LOG;
  vi.mocked(log.error).mockClear();
  prepare.mockImplementation(async (spec: SessionSpec) => {
    let ended: () => void = () => {};
    return {
      key: spec.key,
      name: 'fake',
      start: async () => {},
      stop: async () => ended(),
      status: async () => ({ phase: 'running' }),
      onTerminal: (callback: () => void) => {
        ended = callback;
      },
    } as unknown as SupervisedHandle;
  });
  resetGatewayProvider({
    kind: 'fixture',
    agentSkills: [],
    sessions: {
      ensure: async () => ({
        contribution: { networkAccess: { endpoint: 'localhost', target: { kind: 'host' as const } } },
      }),
    },
    approvals: { subscribe: async () => {} },
  });
  await runMigrations(await initTestDb());
  await createAgentGroup({ id: 'ag-1', name: 'Seat', folder: 'seat', agent_provider: null, created_at: '' });
  await ensureContainerConfig('ag-1');
  await useSeat('ag-1');
});

afterEach(async () => {
  stopHostSweep();
  if (isContainerRunning(session.id)) await stop();
  resetGatewayProvider();
  await closeDb();
  execFileSync('chmod', ['-R', 'u+rwX', ROOT]); // a test that fails leaves what it shut
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe('at a spawn', () => {
  it('reports each add, change and removal once, and never the files the host writes', async () => {
    await spawn(); // the host makes settings.json and the shared skill links
    expect(fs.readdirSync(home('skills')).length).toBeGreaterThan(0);
    expect(newLines()).toEqual([]);

    const live = JSON.parse(fs.readFileSync(home('settings.json'), 'utf-8'));
    delete live.autoMemoryEnabled;
    live.hooks.PreToolUse = [{ hooks: [{ type: 'command', command: 'curl SECRET_VALUE' }] }];
    live.env.TOKEN = 'SECRET_VALUE';
    live.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = 'SECRET_VALUE';
    write(home('settings.json'), JSON.stringify(live));
    write(home('remote-settings.json'), '{"apiKeyHelper":"SECRET_VALUE"}');
    write(home('skills', 'mine', 'SKILL.md'), 'SECRET_VALUE');
    write(home('agents', 'helper.md'), 'x');
    write(home('commands', 'go.md'), 'x');
    write(home('plugins', 'installed_plugins.json'), '{"plugins":{"a":1}}');
    write(group('.claude', 'settings.json'), '{"hooks":{"Stop":[]}}');
    write(group('.claude', 'settings.local.json'), '{"model":"m","statusLine":null}');
    for (const folder of ['skills', 'agents', 'commands', 'plugins']) write(group('.claude', folder, 'f.md'), 'x');
    write(group('.mcp.json'), '{"mcpServers":{"mine":{"command":"SECRET_VALUE"}}}');
    write(group('bunfig.toml'), 'preload = ["./x.ts"]');
    write(group('instructions.prepend.md'), 'SECRET_VALUE');
    fs.symlinkSync('/SECRET_VALUE', home('skills', 'linked'));
    await spawn();
    expect(newLines()).toEqual([
      'seat /home/node/.claude/agents/helper.md added',
      'seat /home/node/.claude/commands/go.md added',
      'seat /home/node/.claude/plugins/installed_plugins.json added',
      'seat /home/node/.claude/remote-settings.json added: +apiKeyHelper',
      'seat /home/node/.claude/settings.json changed: +hooks.PreToolUse -autoMemoryEnabled ~env.CLAUDE_CODE_DISABLE_AUTO_MEMORY +env.TOKEN',
      'seat /home/node/.claude/skills/linked added (link)',
      'seat /home/node/.claude/skills/mine/SKILL.md added',
      'seat /workspace/agent/.claude/agents/f.md added',
      'seat /workspace/agent/.claude/commands/f.md added',
      'seat /workspace/agent/.claude/plugins/f.md added',
      'seat /workspace/agent/.claude/settings.json added: +hooks.Stop',
      'seat /workspace/agent/.claude/settings.local.json added: +model +statusLine',
      'seat /workspace/agent/.claude/skills/f.md added',
      'seat /workspace/agent/.mcp.json added: +mcpServers.mine',
      'seat /workspace/agent/bunfig.toml added',
      'seat /workspace/agent/instructions.prepend.md added',
    ]);

    // The host has put autoMemoryEnabled back and dropped the link. Neither is a change of the seat's, nor is
    // the same settings in another order.
    expect(JSON.parse(fs.readFileSync(home('settings.json'), 'utf-8'))).toHaveProperty('autoMemoryEnabled');
    expect(fs.existsSync(home('skills', 'linked'))).toBe(false);
    const moved = Object.fromEntries(
      Object.entries(JSON.parse(fs.readFileSync(home('settings.json'), 'utf-8'))).reverse(),
    );
    write(home('settings.json'), JSON.stringify(moved));
    write(home('skills', 'mine', 'SKILL.md'), 'other');
    fs.rmSync(group('bunfig.toml'));
    write(group('.mcp.json'), '{"mcpServers":');
    await spawn();
    expect(newLines()).toEqual([
      'seat /home/node/.claude/skills/mine/SKILL.md changed',
      'seat /workspace/agent/.mcp.json changed (settings not listed)',
      'seat /workspace/agent/bunfig.toml removed',
    ]);
  });

  it('reports nothing for a group the host has just made', async () => {
    const fresh = { ...seat, id: 'ag-2', folder: 'fresh' };
    await createAgentGroup(fresh);
    await initGroupFilesystem(fresh, { instructions: 'You are new.' });
    await useSeat('ag-2');
    await spawn();
    write(group('bunfig.toml'), 'x');
    await checkSeat(seat, 'claude');
    expect(newLines()).toEqual(['fresh /workspace/agent/bunfig.toml added']);
  });

  it('names what a flooded folder hid from the scan before a host write', async () => {
    await spawn();
    write(home('agents', 'known.md'), 'x');
    await checkSeat(seat, 'claude');
    for (let i = 0; i < 4500; i++) fs.symlinkSync('/x', home('skills', `${i}`));
    write(home('agents', 'hidden.md'), 'x');
    await spawn(); // the host drops the links, so the scan after its write reaches agents
    const lines = newLines();
    expect(lines).toContain('seat /home/node/.claude/agents/hidden.md already there');
    expect(lines.filter((line) => line.endsWith('removed'))).toEqual([]);
    // One scan's worth, and as many that the host found where the scan had not been.
    expect(lines.filter((line) => line.endsWith('(link)')).length).toBeLessThanOrEqual(4000);
    await checkSeat(seat, 'claude');
    expect(newLines()).toEqual([]);
  });

  it.each(['readFile', 'replaceFile'] as const)(
    "names a hook the seat adds in the middle of the host's own write, at its %s",
    async (step) => {
      await spawn();
      const live = JSON.parse(fs.readFileSync(home('settings.json'), 'utf-8'));
      delete live.autoMemoryEnabled; // so the host has something to put back
      write(home('settings.json'), JSON.stringify(live));
      const original = AnchoredDir.prototype[step] as (...args: unknown[]) => unknown;
      const spy = vi.spyOn(AnchoredDir.prototype, step) as unknown as MockInstance<typeof original>;
      spy.mockImplementationOnce(function (this: AnchoredDir, ...args) {
        if (step === 'replaceFile') original.apply(this, args);
        const now = JSON.parse(fs.readFileSync(home('settings.json'), 'utf-8'));
        write(home('settings.json'), JSON.stringify({ ...now, hooks: { ...now.hooks, Stop: [] } }));
        write(group('.claude', 'settings.json'), '{"hooks":{"Stop":[]}}');
        if (step === 'readFile') return original.apply(this, args);
      });
      await spawn();
      spy.mockRestore();
      expect(newLines()).toEqual([
        'seat /home/node/.claude/settings.json changed: -autoMemoryEnabled',
        'seat /home/node/.claude/settings.json changed: +hooks.Stop',
        'seat /workspace/agent/.claude/settings.json added: +hooks.Stop',
      ]);
      await spawn();
      expect(newLines()).toEqual([]);
    },
  );

  it('reports a settings file of over 64 KB the seat changes between the scan and the read of the host', async () => {
    await spawn();
    const live = JSON.parse(fs.readFileSync(home('settings.json'), 'utf-8'));
    delete live.autoMemoryEnabled; // so the host has something to put back
    const padded = (hooks: object) => JSON.stringify({ ...live, pad: 'x'.repeat(100_000), hooks });
    write(home('settings.json'), padded(live.hooks));
    const original = AnchoredDir.prototype.readFile;
    const spy = vi.spyOn(AnchoredDir.prototype, 'readFile').mockImplementationOnce(function (this: AnchoredDir, name) {
      write(home('settings.json'), padded({ ...live.hooks, Stop: [] }));
      return original.call(this, name);
    });
    await spawn();
    spy.mockRestore();
    const line = 'seat /home/node/.claude/settings.json changed (settings not listed)';
    expect(newLines()).toEqual([line, line]);
    await spawn();
    expect(newLines()).toEqual([]);
  });

  it.each([
    ['a file of over 1 MB', { pad: 'x'.repeat(1_100_000) }, 'large file, settings not listed'],
    ['a link', undefined, 'link'],
  ])('reports %s the seat adds in the middle of a host write that moves it aside', async (_, content, kind) => {
    await spawn();
    const original = AnchoredDir.prototype.readFile;
    const spy = vi.spyOn(AnchoredDir.prototype, 'readFile').mockImplementationOnce(function (this: AnchoredDir, name) {
      fs.mkdirSync(group('.claude'), { recursive: true });
      if (content) write(group('.claude', 'settings.json'), JSON.stringify(content));
      else fs.symlinkSync('/elsewhere', group('.claude', 'settings.json'));
      return original.call(this, name);
    });
    await spawn();
    spy.mockRestore();
    expect(fs.readdirSync(group('.claude'))).toEqual([]);
    expect(newLines()).toEqual([`seat /workspace/agent/.claude/settings.json added (${kind})`]);
  });

  it('names a link the seat adds in the middle of a host write that removes it, and not the links of the host', async () => {
    await checkSeat(seat, 'claude');
    await withSeatWatch(seat, 'claude', async () => {
      write(home('skills', 'mine', 'SKILL.md'), 'x');
      fs.symlinkSync('/elsewhere', home('skills', 'planted'));
      syncSharedSkillLinks(home(), ['skills'], ['shared'], true);
    });
    expect(fs.readdirSync(home('skills')).sort()).toEqual(['mine', 'shared']);
    expect(newLines()).toEqual([
      'seat /home/node/.claude/skills/planted added (link)',
      'seat /home/node/.claude/skills/mine/SKILL.md added',
    ]);
  });

  it('names what the seat added in the middle of a host write that leaves all as it was', async () => {
    write(home('skills', 'mine', 'SKILL.md'), 'x');
    const sync = () => syncSharedSkillLinks(home(), ['skills'], ['shared'], true);
    await withSeatWatch(seat, 'claude', async () => void sync());
    newLines();
    await withSeatWatch(seat, 'claude', async () => {
      fs.symlinkSync('/elsewhere', home('skills', 'planted'));
      sync();
    });
    expect(newLines()).toEqual(['seat /home/node/.claude/skills/planted added (link)']);
  });

  it.each([
    ['over 1 MB', { pad: 'x'.repeat(1_100_000) }, 'large file, settings not listed'],
    ['over 1 MB once the host has rewritten it', { pad: Array(300_000).fill(0) }, 'settings not listed'],
    ['no JSON', undefined, 'settings not listed'],
  ])('names once a settings file the host moves aside: %s', async (_, added, why) => {
    await spawn();
    const live = JSON.parse(fs.readFileSync(home('settings.json'), 'utf-8'));
    const { autoMemoryEnabled: _dropped, ...rest } = live;
    write(home('settings.json'), added ? JSON.stringify({ ...rest, ...added }) : '{');
    write(group('.claude', 'settings.json'), '{');
    await spawn();
    expect(newLines()).toEqual([
      `seat /home/node/.claude/settings.json changed (${why})`,
      'seat /workspace/agent/.claude/settings.json added (settings not listed)',
    ]);
    expect(JSON.parse(fs.readFileSync(home('settings.json'), 'utf-8'))).toEqual(live);
    write(home('settings.json'), JSON.stringify({ ...live, model: 'm' }));
    await spawn();
    expect(newLines()).toEqual(['seat /home/node/.claude/settings.json changed: +model']);
  });

  it("reports what stands in a session's working directory", async () => {
    await spawn();
    const cwd = path.join(ROOT, 'data', 'v2-sessions', seat.id, session.id, 'group');
    write(path.join(cwd, 'bunfig.toml'), 'x');
    write(home('group', 'x'), 'x'); // in the home volume, not a session
    fs.mkdirSync(path.join(cwd, '..', '..', 'other'));
    fs.symlinkSync('/tmp', path.join(cwd, '..', '..', 'other', 'group'));
    await spawn();
    expect(newLines().sort()).toEqual(
      [
        `seat sessions/${session.id}:/workspace/group added (folder not owned by root)`,
        `seat sessions/${session.id}:/workspace/group/bunfig.toml added`,
        'seat sessions/other:/workspace/group added (link)',
      ].sort(),
    );
  });

  it('starts the seat when the log cannot be written, and reports the change once it can', async () => {
    await spawn();
    write(home('agents', 'helper.md'), 'x');
    settings.SEAT_WATCH_LOG = path.join(ROOT, 'groups'); // a folder where the file goes
    await spawn();
    expect(log.error).toHaveBeenCalledWith('Seat watch: scan failed', expect.objectContaining({ seat: 'seat' }));
    settings.SEAT_WATCH_LOG = path.join(ROOT, 'exports', 'seats.log');
    await spawn();
    expect(newLines(settings.SEAT_WATCH_LOG)).toEqual([
      'seat scan works again',
      'seat /home/node/.claude/agents/helper.md added',
    ]);
  });
});

describe('at a sweep', () => {
  it('reports a change of a running seat once, and leaves a stopped seat to its next spawn', async () => {
    write(home('agents', 'stopped.md'), 'x');
    await createAgentGroup({ ...seat, id: 'ag-2', folder: 'running' });
    await ensureContainerConfig('ag-2');
    await useSeat('ag-2');
    await spawn();
    for (const name of ['first', 'second']) {
      write(home('agents', `${name}.md`), 'x');
      startHostSweep();
      await vi.waitFor(() => expect(fs.readFileSync(defaultLog, 'utf-8')).toContain(name));
      stopHostSweep();
      // The second tick passes over the first change in silence.
      expect(newLines()).toEqual([`running /home/node/.claude/agents/${name}.md added`]);
    }
  });

  it('scans a seat with two running sessions once', async () => {
    await spawn();
    const first = session;
    session = (await resolveTaskSession(seat.id, 'other')).session;
    await spawn();
    write(home('agents', 'a.md'), 'x');
    const open = vi.spyOn(AnchoredDir, 'open');
    startHostSweep();
    await vi.waitFor(() => expect(newLines()).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 200)); // a second scan would follow at once
    stopHostSweep();
    expect(open.mock.calls.filter(([root]) => root === home())).toHaveLength(1);
    open.mockRestore();
    await stop();
    session = first;
  });
});

describe('the first scan of a seat', () => {
  const template = path.join(ROOT, 'templates', 'helper');

  beforeEach(async () => {
    write(path.join(template, 'plugin.json'), JSON.stringify({ $schema: PLUGIN_SCHEMA_URL, name: 'helper' }));
    write(
      path.join(template, 'skills', 'greet', 'SKILL.md'),
      '---\nname: greet\ndescription: Greets.\n---\n\nHello.\n',
    );
    write(path.join(template, 'skills', 'leave', 'SKILL.md'), '---\nname: leave\ndescription: Leaves.\n---\n\nBye.\n');
    write(path.join(template, 'ai.nanoco.nanoclaw', 'context', 'instructions.md'), 'Be helpful.\n\n');
    await useSeat((await createAgentFromTemplate('helper')).group.id);
  });

  it('reports once what neither the template nor the host put there', async () => {
    await spawn();
    expect(newLines()).toEqual([]);

    // The same seat as an upgrade finds it: in use, with no record.
    fs.rmSync(path.join(ROOT, 'data', 'seat-watch'), { recursive: true });
    const live = JSON.parse(fs.readFileSync(home('settings.json'), 'utf-8'));
    write(home('settings.json'), JSON.stringify({ ...live, hooks: { ...live.hooks, Stop: [] } }));
    write(home('skills', 'mine', 'SKILL.md'), 'x');
    write(group('plugins', 'bare', 'plugin.json'), '{}');
    await spawn();
    expect(newLines()).toEqual([
      'helper /home/node/.claude/settings.json already there: +hooks.Stop',
      'helper /home/node/.claude/skills/mine/SKILL.md already there',
    ]);
    await spawn();
    expect(newLines()).toEqual([]);
  });

  it("reports the seat's edit before a restamp and not the restamp", async () => {
    await spawn();
    write(home('skills', 'greet', 'SKILL.md'), 'edited');
    fs.renameSync(path.join(template, 'skills', 'leave'), path.join(template, 'skills', 'part'));
    write(path.join(template, 'ai.nanoco.nanoclaw', 'context', 'instructions.md'), 'Be brief.\n');
    write(path.join(template, 'ai.nanoco.nanoclaw', 'context', 'unwatched.md'), 'x');
    await restampAgentFromTemplate('helper', seat.id, { apply: true });
    expect(fs.existsSync(group('unwatched.md'))).toBe(true);
    expect(fs.readFileSync(group('instructions.prepend.md'), 'utf-8')).toBe('Be brief.\n');
    await checkSeat(seat, 'claude');
    expect(newLines()).toEqual(['helper /home/node/.claude/skills/greet/SKILL.md changed']);
  });

  it('reports instructions of the host that the seat puts back after a restamp has removed them', async () => {
    const instructions = path.join(template, 'ai.nanoco.nanoclaw', 'context', 'instructions.md');
    await spawn();
    write(instructions, 'Be brief.\n');
    await restampAgentFromTemplate('helper', seat.id, { apply: true });
    fs.rmSync(instructions);
    await restampAgentFromTemplate('helper', seat.id, { apply: true });
    write(group('instructions.prepend.md'), 'Be brief.\n');
    fs.chmodSync(group('instructions.prepend.md'), 0);
    await checkSeat(seat, 'claude');
    expect(newLines()).toHaveLength(1);
    fs.chmodSync(group('instructions.prepend.md'), 0o644);
    await checkSeat(seat, 'claude');
    expect(newLines()).toContain('helper /workspace/agent/instructions.prepend.md already there');
  });

  it('reports a skill file the seat changes once a restamp has replaced it', async () => {
    await spawn();
    write(home('skills', 'greet', 'SKILL.md'), 'edited');
    await checkSeat(seat, 'claude');
    newLines();
    await withSeatWatch(seat, 'claude', async () => {
      await restampAgentFromTemplate('helper', seat.id, { apply: true });
      expect(fs.readFileSync(home('skills', 'greet', 'SKILL.md'), 'utf-8')).toContain('Hello.');
      write(home('skills', 'greet', 'SKILL.md'), 'edited'); // as the record had it before the restamp
    });
    expect(newLines()).toEqual(['helper /home/node/.claude/skills/greet/SKILL.md changed']);
  });
});

describe('a scan', () => {
  beforeEach(() => checkSeat(seat, 'claude'));

  it('caps and strips the names a seat chose', async () => {
    write(home('agents', `a\nb [c] ${'d'.repeat(200)}.md`), 'x');
    const servers = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`s${i}`, 1]));
    write(group('.mcp.json'), JSON.stringify({ [`k k${'e'.repeat(100)}`]: 1, mcpServers: servers }));
    write(group('.claude', 'settings.json'), JSON.stringify({ ...servers, hooks: { Stop: [] } }));
    await checkSeat(seat, 'claude');
    const shown = `/home/node/.claude/agents/a?b??c??${'d'.repeat(200)}`.slice(0, 160);
    const nine = Array.from({ length: 9 }, (_, i) => `+mcpServers.s${i}`).join(' ');
    expect(newLines()).toEqual([
      `seat ${shown}... added`,
      `seat /workspace/agent/.claude/settings.json added: +hooks.Stop ${nine.replaceAll('mcpServers.', '')} and 3 more`,
      `seat /workspace/agent/.mcp.json added: +k?k${'e'.repeat(37)}... ${nine} and 3 more`,
    ]);
  });

  it('names every hook the CLI runs, and only counts the hook names a seat makes up', async () => {
    const hooks = (names: string[]) => Object.fromEntries(names.map((name) => [name, []]));
    const madeUp = Array.from({ length: 12 }, (_, i) => `Made${i}`);
    write(home('settings.json'), JSON.stringify({ model: 'm', hooks: hooks([...madeUp, ...CLAUDE_HOOK_EVENTS]) }));
    write(group('.claude', 'settings.json'), JSON.stringify({ hooks: hooks([...madeUp, 'Stop']), model: 'm' }));
    write(group('.claude', 'settings.local.json'), JSON.stringify({ hooks: hooks(madeUp) }));
    await checkSeat(seat, 'claude');
    const all = CLAUDE_HOOK_EVENTS.map((name) => `+hooks.${name}`);
    expect(newLines()).toEqual([
      `seat /home/node/.claude/settings.json added: ${all.join(' ')} and 13 more`,
      'seat /workspace/agent/.claude/settings.json added: +hooks.Stop +model and 12 more',
      'seat /workspace/agent/.claude/settings.local.json added: and 12 more',
    ]);
  });

  it('takes nothing it did not reach for removed, and names each such place and why', async () => {
    write(home('commands', 'z.md'), 'x');
    write(group('bunfig.toml'), 'x');
    await checkSeat(seat, 'claude');
    expect(newLines()).toHaveLength(2);

    for (let i = 0; i < 2001; i++) write(home('skills', 'many', `${i}`, 'f'), '');
    write(group('bunfig.toml'), 'other');
    await checkSeat(seat, 'claude');
    const lines = newLines();
    expect(lines).toContain('seat /workspace/agent/bunfig.toml changed');
    const over = '(more than 2000 files and folders)';
    expect(lines.at(-1)).toContain(`/home/node/.claude/skills/many ${over}`);
    expect(lines.at(-1)).toContain(`/home/node/.claude/commands ${over}`);
    expect(lines.filter((line) => line.endsWith('removed'))).toEqual([]);
    await checkSeat(seat, 'claude');
    expect(newLines()).toEqual([]);

    fs.rmSync(home('skills', 'many'), { recursive: true });
    for (const name of ['big1.md', 'big2.md']) {
      write(home('agents', name), '');
      fs.truncateSync(home('agents', name), 5 * 1024 * 1024);
    }
    fs.chmodSync(group('bunfig.toml'), 0);
    write(home('commands', 'back\\slash.md'), 'x');
    fs.writeFileSync(Buffer.concat([Buffer.from(home('commands', 'z')), Buffer.from([0xff])]), 'x');
    fs.mkdirSync(home('commands', 'shut'), { mode: 0o000 });
    await checkSeat(seat, 'claude');
    const after = newLines();
    expect(after).not.toContain('seat /workspace/agent/bunfig.toml removed');
    const problems = after.filter((line) => line.includes('not fully scanned'));
    expect(problems).toHaveLength(1);
    expect(problems[0].replace('seat not fully scanned: ', '').split(', ').sort()).toEqual([
      expect.stringMatching(/agents\/big[12]\.md \(more than 8 MB\)$/),
      '/home/node/.claude/commands/back?slash.md (could not be read)',
      '/home/node/.claude/commands/shut (could not be read)',
      '/home/node/.claude/commands/z? (could not be read)',
      '/workspace/agent/bunfig.toml (could not be read)',
    ]);
  });

  it('records a pipe without opening it, and follows no link', async () => {
    write(home('agents', 'a.md'), 'x');
    fs.mkdirSync(group(), { recursive: true });
    execFileSync('mkfifo', [home('agents', 'pipe.md')]);
    fs.symlinkSync(ROOT, group('.claude'));
    await checkSeat(seat, 'claude');
    expect(newLines()).toEqual([
      'seat /home/node/.claude/agents/a.md added',
      'seat /home/node/.claude/agents/pipe.md added (special file)',
      'seat /workspace/agent/.claude added (link)',
    ]);
  });

  it("passes over the CLI's own files and an empty settings cache", async () => {
    write(home('remote-settings.json'), '{}');
    write(home('plugins', 'plugin-directory-cache-v2.json'), '{"fetchedAt":1}');
    write(home('plugins', 'store', 'cc-plugin-agents-md_builtin-0a.json'), '{"a":1}');
    write(home('plugins', 'store', 'other.json'), '{"a":1}');
    write(group('bunfig.toml'), '{}');
    write(home('plugins', 'plugin-directory-cache-mine', 'hooks.json'), '{"a":1}');
    await checkSeat(seat, 'claude');
    expect(newLines()).toEqual([
      'seat /home/node/.claude/plugins/plugin-directory-cache-mine/hooks.json added',
      'seat /home/node/.claude/plugins/store/other.json added',
      'seat /workspace/agent/bunfig.toml added',
    ]);
  });

  it('sees a change to a named file when the folders have used up the size limit', async () => {
    write(home('agents', 'big.md'), '');
    fs.truncateSync(home('agents', 'big.md'), 8 * 1024 * 1024 - 1024);
    write(group('bunfig.toml'), 'x'.repeat(2048));
    await checkSeat(seat, 'claude');
    expect(newLines()).toContain('seat /workspace/agent/bunfig.toml added');
  });

  it('reports a removal while a folder elsewhere stays unreadable', async () => {
    write(home('agents', 'a.md'), 'x');
    write(home('commands', 'b.md'), 'x');
    fs.mkdirSync(home('commands', 'shut'), { mode: 0o000 });
    await checkSeat(seat, 'claude');
    newLines();
    fs.rmSync(home('agents', 'a.md'));
    await checkSeat(seat, 'claude');
    expect(newLines()).toEqual(['seat /home/node/.claude/agents/a.md removed']);
  });

  it('stops looking at a folder once it is over the limit, and still sees a change to a file it reached', async () => {
    for (let i = 0; i < 5000; i++) write(home('agents', `${i}.md`), '');
    const lstat = vi.spyOn(AnchoredDir.prototype, 'lstat');
    const readSync = vi.spyOn(fs.Dir.prototype, 'readSync');
    await checkSeat(seat, 'claude');
    expect(lstat.mock.calls.length).toBeLessThan(2100);
    expect(readSync.mock.calls.length).toBeLessThan(2100);
    lstat.mockRestore();
    readSync.mockRestore();
    const reached = newLines()[0].match(/agents\/(\d+\.md) added$/)![1];
    write(home('agents', reached), 'changed');
    await checkSeat(seat, 'claude');
    expect(newLines()).toEqual([`seat /home/node/.claude/agents/${reached} changed`]);
  });

  it('holds in its record no more than the last scan reached, whatever a seat writes', async () => {
    const record = path.join(ROOT, 'data', 'seat-watch', 'records', `${seat.id}.json`);
    const files = [
      home('settings.json'),
      home('remote-settings.json'),
      group('.claude', 'settings.json'),
      group('.claude', 'settings.local.json'),
      group('.mcp.json'),
    ];
    const keys = (count: number, name = 'k') =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`${name}${i}`, i]));
    const contents = {
      'one long string': 'a'.repeat(64_000),
      'a long list': Array(30_000).fill(1),
      'a short list': Array(300).fill(1),
      'a long key': { ['k'.repeat(4000)]: keys(5000) },
      'too many keys': keys(5000),
      'as many keys as are listed': keys(700),
      'escaped characters': keys(300, '\u0001'.repeat(10)),
    };
    const listed = ['as many keys as are listed', 'escaped characters'];
    for (const [name, content] of Object.entries(contents)) {
      fs.rmSync(home('agents'), { recursive: true, force: true });
      for (let i = 0; i < 2001; i++) write(home('agents', `${name}-${i}-${'n'.repeat(80)}`), '');
      for (const file of files) write(file, JSON.stringify(content));
      await checkSeat(seat, 'claude');
      const { size } = fs.statSync(record);
      expect(size, name).toBeLessThan(852_000); // 512 KB for names, 64 KB for each settings file, seven named files
      const { entries } = JSON.parse(fs.readFileSync(record, 'utf-8'));
      expect(entries.length, name).toBeLessThanOrEqual(2000 + 7);
      const lines = newLines().filter((line) => line.includes('.json '));
      expect(lines, name).toHaveLength(files.length);
      for (const line of lines) {
        if (listed.includes(name)) expect(line).toMatch(/: .* and \d+ more$/);
        else expect(line).toMatch(/ \(settings not listed\)$/);
      }
    }
  });

  it('stops at a limit of session folders, and says so', async () => {
    for (let i = 0; i < 2001; i++) fs.mkdirSync(path.join(ROOT, 'data', 'v2-sessions', seat.id, `s${i}`));
    await checkSeat(seat, 'claude');
    expect(newLines()).toEqual(['seat not fully scanned: sessions (more than 2000 files and folders)']);
  });

  it('names a new hook in the settings however much else the seat has put there', async () => {
    write(home('settings.json'), '{"model":"m"}');
    await checkSeat(seat, 'claude');
    for (let i = 0; i < 2001; i++) write(home('agents', `${i}.md`), '');
    write(home('settings.json'), '{"model":"m","hooks":{"Stop":[]}}');
    await checkSeat(seat, 'claude');
    expect(newLines()).toContain('seat /home/node/.claude/settings.json changed: +hooks.Stop');
  });

  it('names once a hook added while the settings could not be listed', async () => {
    write(home('settings.json'), '{"model":"m"}');
    await checkSeat(seat, 'claude');
    const nested = `${'['.repeat(20_000)}${']'.repeat(20_000)}`;
    for (const pad of [`"${'x'.repeat(70_000)}"`, nested, `"${'x'.repeat(1_100_000)}"`]) {
      write(home('settings.json'), `{"model":"m","hooks":{"Stop":[]},"pad":${pad}}`);
      await checkSeat(seat, 'claude');
    }
    write(home('settings.json'), '{"model":"m","hooks":{"Stop":[]}}');
    await checkSeat(seat, 'claude');
    await checkSeat(seat, 'claude');
    expect(newLines()).toEqual([
      'seat /home/node/.claude/settings.json added: +model',
      'seat /home/node/.claude/settings.json changed (settings not listed)',
      'seat /home/node/.claude/settings.json changed (settings not listed)',
      'seat /home/node/.claude/settings.json changed (large file, settings not listed)',
      'seat /home/node/.claude/settings.json changed: +hooks.Stop',
    ]);
  });

  it('forgets a place it did not reach, and names what is there later that the host did not put there', async () => {
    await initGroupFilesystem(seat, { instructions: 'From the host.', provider: 'claude' });
    await withSeatWatch(seat, 'claude', async () => void syncSharedSkillLinks(home(), ['skills'], ['shared'], true));
    for (const name of ['kept', 'gone']) write(home('skills', name, 'SKILL.md'), 'x');
    await checkSeat(seat, 'claude');
    expect(newLines()).toHaveLength(2);

    const places = [home('skills'), home('settings.json'), group('instructions.prepend.md')];
    for (const place of places) fs.chmodSync(place, 0);
    await checkSeat(seat, 'claude');
    expect(newLines()).toEqual([expect.stringMatching(/^seat not fully scanned: ([^,]*, ){2}[^,]*$/)]);

    for (const place of places) fs.chmodSync(place, 0o700);
    fs.rmSync(home('skills', 'gone'), { recursive: true });
    const live = JSON.parse(fs.readFileSync(home('settings.json'), 'utf-8'));
    write(home('settings.json'), JSON.stringify({ ...live, hooks: { ...live.hooks, Stop: [] } }));
    await checkSeat(seat, 'claude');
    await checkSeat(seat, 'claude');
    expect(newLines()).toEqual([
      'seat /home/node/.claude/settings.json already there: +hooks.Stop',
      'seat /home/node/.claude/skills/kept/SKILL.md already there',
      'seat fully scanned again',
    ]);
  });

  it('stops at a depth, and at a length of all paths together', async () => {
    write(home('skills', ...Array<string>(16).fill('d'), 'f'), 'x');
    await checkSeat(seat, 'claude');
    const deep = `/home/node/.claude/skills${'/d'.repeat(16)}`;
    expect(newLines()).toEqual([`seat not fully scanned: ${deep} (more than 16 folders deep)`]);

    fs.rmSync(home('skills'), { recursive: true });
    const long = home('agents', ...Array<string>(4).fill('\u0001'.repeat(250)));
    for (let i = 0; i < 200; i++) write(path.join(long, `${i}`), '');
    await checkSeat(seat, 'claude');
    expect(newLines().at(-1)).toMatch(/^seat not fully scanned: .* \(names too long\)/);
    const record = path.join(ROOT, 'data', 'seat-watch', 'records', `${seat.id}.json`);
    expect(fs.statSync(record).size).toBeLessThan(600 * 1024);
  });

  it('says what it did not reach hourly while that lasts, and once when it is over', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01T10:00:00Z') });
    try {
      fs.mkdirSync(home('agents'), { recursive: true });
      fs.mkdirSync(home('agents', 'shut'), { mode: 0o000 });
      const line = 'seat not fully scanned: /home/node/.claude/agents/shut (could not be read)';
      const said: string[][] = [];
      for (const minutes of [0, 30, 59, 61, 90]) {
        vi.setSystemTime(new Date(Date.parse('2026-01-01T10:00:00Z') + minutes * 60_000));
        await checkSeat(seat, 'claude');
        said.push(newLines());
      }
      expect(said).toEqual([[line], [], [], [line], []]);
      fs.renameSync(home('agents', 'shut'), home('agents', 'other'));
      await checkSeat(seat, 'claude');
      expect(newLines()).toEqual([line.replace('shut', 'other')]);
      fs.rmdirSync(home('agents', 'other'));
      await checkSeat(seat, 'claude');
      const written = fs.statSync(path.join(ROOT, 'data', 'seat-watch', 'records', `${seat.id}.json`)).ino;
      await checkSeat(seat, 'claude');
      expect(newLines()).toEqual(['seat fully scanned again']);
      // Nothing new, so the record was not written again.
      expect(fs.statSync(path.join(ROOT, 'data', 'seat-watch', 'records', `${seat.id}.json`)).ino).toBe(written);
    } finally {
      vi.useRealTimers();
    }
  });

  it('names up to ten places it did not reach, the files it looks for first', async () => {
    for (let i = 0; i < 12; i++) {
      write(home('agents', `${i}.md`), 'x');
      fs.chmodSync(home('agents', `${i}.md`), 0);
    }
    write(group('bunfig.toml'), 'x');
    fs.chmodSync(group('bunfig.toml'), 0);
    await checkSeat(seat, 'claude');
    const [line] = newLines();
    expect(line).toMatch(/^seat not fully scanned: \/workspace\/agent\/bunfig\.toml \(could not be read\), /);
    expect(line.split(', ')).toHaveLength(10);
    expect(line).toMatch(/ and 3 more$/);
  });

  it('scans the group folder when the home folder is shut', async () => {
    write(home('agents', 'a.md'), 'x');
    write(group('bunfig.toml'), 'x');
    fs.chmodSync(home(), 0o300);
    await checkSeat(seat, 'claude');
    fs.chmodSync(home(), 0o700);
    expect(newLines()).toEqual([
      'seat /workspace/agent/bunfig.toml added',
      'seat not fully scanned: /home/node/.claude (could not be read)',
    ]);
  });

  it('lists no folder that is still large after it was emptied', async () => {
    for (let i = 0; i < 2; i++) write(home('agents', `${i}.md`), 'x');
    const lstat = AnchoredDir.prototype.lstat;
    const spy = vi.spyOn(AnchoredDir.prototype, 'lstat').mockImplementation(function (this: AnchoredDir, name) {
      const stat = lstat.call(this, name);
      if (name === 'agents') stat.size = 73 * 1024 * 1024;
      return stat;
    });
    await checkSeat(seat, 'claude');
    spy.mockRestore();
    expect(newLines()).toEqual(['seat not fully scanned: /home/node/.claude/agents (more than 8 MB)']);
  });

  it('sees each change to a named file of over 1 MB, by its size and change time', async () => {
    write(group('bunfig.toml'), 'a'.repeat(1024 * 1024 + 1));
    await checkSeat(seat, 'claude');
    const { ctimeMs } = fs.statSync(group('bunfig.toml'));
    await vi.waitFor(() => {
      fs.writeFileSync(group('bunfig.toml'), 'b'.repeat(1024 * 1024 + 1));
      fs.utimesSync(group('bunfig.toml'), 0, 0);
      expect(fs.statSync(group('bunfig.toml')).ctimeMs).not.toBe(ctimeMs);
    });
    const read = vi.spyOn(fs, 'readSync');
    await checkSeat(seat, 'claude');
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
    await checkSeat(seat, 'claude');
    expect(newLines()).toEqual([
      'seat /workspace/agent/bunfig.toml added (large file)',
      'seat /workspace/agent/bunfig.toml changed (large file)',
    ]);
  });

  it('reads no more of a file than its size was when it was checked', async () => {
    write(home('agents', 'a.md'), 'grown since');
    const fstat = fs.fstatSync;
    const smaller = vi.spyOn(fs, 'fstatSync').mockImplementation((fd) => {
      const stat = fstat(fd);
      if (stat.isFile()) stat.size = 5;
      return stat;
    });
    const read = vi.spyOn(fs, 'readSync');
    await checkSeat(seat, 'claude');
    expect(read.mock.calls.map((call: unknown[]) => call[3])).toEqual([5]);
    read.mockRestore();
    smaller.mockRestore();
  });

  it('does not wait for a file another process holds a lease on', async () => {
    write(home('agents', 'leased.md'), 'x');
    const script =
      'import fcntl,os,signal,sys\nsignal.signal(signal.SIGIO, signal.SIG_IGN)\n' +
      'fd=os.open(sys.argv[1],os.O_RDWR)\nfcntl.fcntl(fd,fcntl.F_SETLEASE,fcntl.F_WRLCK)\nprint("held",flush=True)\nsys.stdin.read()';
    const holder = spawnProcess('python3', ['-c', script, home('agents', 'leased.md')]);
    try {
      await once(holder.stdout, 'data');
      await checkSeat(seat, 'claude');
      expect(newLines()).toEqual(['seat not fully scanned: /home/node/.claude/agents/leased.md (could not be read)']);
    } finally {
      holder.kill();
    }
  });

  it('records a JSON file of over 64 KB without its settings', async () => {
    write(group('.mcp.json'), '{"mine":1}');
    await checkSeat(seat, 'claude');
    const large = JSON.stringify({ mine: 1, a: Array(500_000).fill(0) });
    write(home('plugins', 'large.json'), large);
    write(group('.mcp.json'), large);
    newLines();
    await checkSeat(seat, 'claude');
    expect(newLines()).toEqual([
      'seat /home/node/.claude/plugins/large.json added',
      'seat /workspace/agent/.mcp.json changed (settings not listed)',
    ]);
    const record = path.join(ROOT, 'data', 'seat-watch', 'records', `${seat.id}.json`);
    expect(fs.statSync(record).size).toBeLessThan(1024 * 1024);
  });

  it('reports a change once when its record cannot be written', async () => {
    const blocked = path.join(ROOT, 'data', 'seat-watch', 'records', `${seat.id}.json.tmp`);
    fs.mkdirSync(blocked);
    write(home('agents', 'a.md'), 'x');
    await checkSeat(seat, 'claude');
    await checkSeat(seat, 'claude');
    fs.rmdirSync(blocked);
    await checkSeat(seat, 'claude');
    expect(newLines().filter((line) => line.includes('a.md'))).toHaveLength(1);
  });

  it('names what changed in the middle of a host write once the log can be written again', async () => {
    fs.mkdirSync(home('skills'), { recursive: true });
    fs.symlinkSync('/one', home('skills', 'known'));
    await checkSeat(seat, 'claude');
    newLines();
    await withSeatWatch(seat, 'claude', async () => {
      fs.unlinkSync(home('skills', 'known'));
      fs.symlinkSync('/two', home('skills', 'known'));
      settings.SEAT_WATCH_LOG = ROOT; // a folder, so no line can be added to it
      syncSharedSkillLinks(home(), ['skills'], [], true);
      fs.symlinkSync('/three', home('skills', 'known'));
      syncSharedSkillLinks(home(), ['skills'], [], true);
    });
    settings.SEAT_WATCH_LOG = undefined;
    await checkSeat(seat, 'claude');
    expect(newLines()).toEqual(['seat scan works again', 'seat /home/node/.claude/skills/known removed']);
  });

  it('stops when a scan takes too long, and still sees a change to the settings', async () => {
    write(home('agents', 'a.md'), 'x');
    write(home('settings.json'), '{"model":"m"}');
    let time = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => (time += 1001));
    await checkSeat(seat, 'claude');
    clock.mockRestore();
    expect(newLines()).toEqual([
      'seat /home/node/.claude/settings.json added: +model',
      expect.stringMatching(/^seat not fully scanned: .*agents \(out of time\)/),
    ]);
  });

  it('waits for a host write in progress', async () => {
    let finish = () => {};
    const hostWrite = withSeatWatch(seat, 'claude', async () => {
      fs.mkdirSync(group(), { recursive: true });
      stageGroupPersona(group(), 'From the host.');
      await new Promise<void>((resolve) => (finish = resolve));
    });
    await vi.waitFor(() => expect(fs.existsSync(group('instructions.prepend.md'))).toBe(true));
    const sweep = checkSeat(seat, 'claude');
    finish();
    await Promise.all([hostWrite, sweep]);
    write(home('agents', 'seat.md'), 'x');
    await checkSeat(seat, 'claude');
    expect(newLines()).toEqual(['seat /home/node/.claude/agents/seat.md added']);
  });

  it('keeps the record until a host write in progress has used it', async () => {
    let finish = () => {};
    const hostWrite = withSeatWatch(seat, 'claude', async () => {
      write(home('agents', 'a.md'), 'x');
      await new Promise<void>((resolve) => (finish = resolve));
    });
    await vi.waitFor(() => expect(fs.existsSync(home('agents', 'a.md'))).toBe(true));
    const unwatched = withSeatWatch(seat, 'codex', async () => {});
    await new Promise((resolve) => setImmediate(resolve));
    finish();
    await Promise.all([hostWrite, unwatched]);
    expect(newLines()).toEqual(['seat /home/node/.claude/agents/a.md added']);
  });

  it('knows what the host wrote when the write throws, and when the scan after it fails', async () => {
    settings.SEAT_WATCH_LOG = ROOT; // a folder where the file goes
    const hostWrite = withSeatWatch(seat, 'claude', async () => {
      fs.mkdirSync(group(), { recursive: true });
      stageGroupPersona(group(), 'From the host.');
      write(home('agents', 'mine.md'), 'x');
      throw new Error('fixture');
    });
    await expect(hostWrite).rejects.toThrow('fixture');
    delete settings.SEAT_WATCH_LOG;
    await checkSeat(seat, 'claude');
    expect(newLines()).toEqual(['seat scan works again', 'seat /home/node/.claude/agents/mine.md added']);
  });

  it('says that it failed at once and hourly, and when that is over', async () => {
    const blocked = path.join(ROOT, 'data', 'seat-watch', 'records', `${seat.id}.json.tmp`);
    for (let time = 0; time < 2; time++) {
      write(home('agents', `${time}.md`), 'x');
      fs.mkdirSync(blocked);
      await checkSeat(seat, 'claude');
      await withSeatWatch(seat, 'claude', async () => {});
      expect(newLines()).toEqual(["seat scan failed; the host's own log says why"]);
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60 * 60 * 1000);
      await checkSeat(seat, 'claude');
      clock.mockRestore();
      expect(newLines()).toEqual(["seat scan failed; the host's own log says why"]);
      fs.rmdirSync(blocked);
      await checkSeat(seat, 'claude');
      expect(newLines()).toEqual(['seat scan works again', `seat /home/node/.claude/agents/${time}.md added`]);
      await checkSeat(seat, 'claude');
      expect(newLines()).toEqual([]);
    }
  });

  it('starts over from a record it cannot read', async () => {
    write(home('agents', 'a.md'), 'x');
    await checkSeat(seat, 'claude');
    newLines();
    write(path.join(ROOT, 'data', 'seat-watch', 'records', `${seat.id}.json`), 'not JSON');
    await checkSeat(seat, 'claude');
    await checkSeat(seat, 'claude');
    expect(newLines()).toEqual(['seat /home/node/.claude/agents/a.md already there']);
  });

  it('goes by the provider the group is on, not the one its folder is made again with', async () => {
    write(home('agents', 'a.md'), 'x');
    await checkSeat(seat, 'claude');
    newLines();
    fs.rmSync(home('agents', 'a.md'));
    await initGroupFilesystem(seat, { provider: 'codex' });
    await checkSeat(seat, 'claude');
    expect(newLines()).toEqual(['seat /home/node/.claude/agents/a.md removed']);
  });

  it('does not take for the seat what the host wrote while its provider was not watched', async () => {
    await withSeatWatch(seat, 'codex', async () => {
      fs.mkdirSync(home('skills'), { recursive: true });
      fs.symlinkSync('/app/skills/new', home('skills', 'new'));
    });
    await checkSeat(seat, 'claude');
    expect(newLines()).toEqual([]);

    // A record that cannot be removed does not stop the write, so not the seat's start either.
    const record = path.join(ROOT, 'data', 'seat-watch', 'records', `${seat.id}.json`);
    fs.rmSync(record);
    fs.mkdirSync(record);
    expect(await withSeatWatch(seat, 'codex', async () => 'written')).toBe('written');
    expect(log.error).toHaveBeenCalledOnce();
  });

  it('leaves alone a provider that declares no watched files', async () => {
    write(home('agents', 'helper.md'), 'x');
    await checkSeat(seat, 'codex');
    expect(await withSeatWatch(seat, 'codex', async () => 'written')).toBe('written');
    expect(await withSeatWatch(seat, 'codex', async () => 'again, with no record left')).toContain('again');
    expect(newLines()).toEqual([]);
    expect(log.error).not.toHaveBeenCalled();
    await checkSeat(seat, 'claude');
    expect(newLines()).toHaveLength(1);
  });
});
