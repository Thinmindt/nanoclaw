/**
 * The seat watch end to end: real spawns, sweeps and restamps against a fake
 * session driver, with each change planted the way a seat would write it. Every
 * "nothing is reported" is asserted next to a planted change on the same path.
 */
import { execFileSync } from 'child_process';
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
      'seat /home/node/.claude/settings.json changed: -autoMemoryEnabled ~env.CLAUDE_CODE_DISABLE_AUTO_MEMORY +env.TOKEN +hooks.PreToolUse',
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
      'seat /workspace/agent/.mcp.json changed: -mcpServers.mine',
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
    for (let i = 0; i < 2001; i++) fs.symlinkSync('/x', home('skills', `${i}`));
    write(home('agents', 'hidden.md'), 'x');
    await spawn(); // the host drops the links, so the scan after its write reaches agents
    expect(newLines()).toContain('seat /home/node/.claude/agents/hidden.md added');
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
        `seat ${session.id}:/workspace/group added (folder not owned by root)`,
        `seat ${session.id}:/workspace/group/bunfig.toml added`,
        'seat other:/workspace/group added (link)',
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
    expect(newLines(settings.SEAT_WATCH_LOG)).toEqual(['seat /home/node/.claude/agents/helper.md added']);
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
});

describe('the first scan of a seat', () => {
  const template = path.join(ROOT, 'templates', 'helper');

  beforeEach(async () => {
    write(path.join(template, 'plugin.json'), JSON.stringify({ $schema: PLUGIN_SCHEMA_URL, name: 'helper' }));
    write(
      path.join(template, 'skills', 'greet', 'SKILL.md'),
      '---\nname: greet\ndescription: Greets.\n---\n\nHello.\n',
    );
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
    write(path.join(template, 'ai.nanoco.nanoclaw', 'context', 'instructions.md'), 'Be brief.\n');
    await restampAgentFromTemplate('helper', seat.id, { apply: true });
    expect(fs.readFileSync(group('instructions.prepend.md'), 'utf-8')).toBe('Be brief.\n');
    await checkSeat(seat, 'claude');
    expect(newLines()).toEqual(['helper /home/node/.claude/skills/greet/SKILL.md changed']);
  });
});

describe('a scan', () => {
  beforeEach(() => checkSeat(seat, 'claude'));

  it('caps and strips the names a seat chose', async () => {
    write(home('agents', `a\nb [c] ${'d'.repeat(200)}.md`), 'x');
    const servers = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`s${i}`, 1]));
    write(group('.mcp.json'), JSON.stringify({ [`k k${'e'.repeat(100)}`]: 1, mcpServers: servers }));
    await checkSeat(seat, 'claude');
    const shown = `/home/node/.claude/agents/a?b??c??${'d'.repeat(200)}`.slice(0, 160);
    const nine = Array.from({ length: 9 }, (_, i) => `+mcpServers.s${i}`).join(' ');
    expect(newLines()).toEqual([
      `seat ${shown}... added`,
      `seat /workspace/agent/.mcp.json added: +k?k${'e'.repeat(37)}... ${nine} and 3 more`,
    ]);
  });

  it('says once that it is incomplete, and takes nothing it did not reach for removed', async () => {
    write(home('skills', 'z', 'SKILL.md'), 'x');
    write(group('bunfig.toml'), 'x');
    await checkSeat(seat, 'claude');
    expect(newLines()).toHaveLength(2);

    for (let i = 0; i < 2001; i++) write(home('skills', 'many', `${i}`, 'f'), '');
    write(group('bunfig.toml'), 'other');
    await checkSeat(seat, 'claude');
    const lines = newLines();
    expect(lines).toContain('seat /workspace/agent/bunfig.toml changed');
    expect(lines).toContain('seat /home/node/.claude/skills/many not fully scanned: more than 2000 files and folders');
    expect(lines.filter((line) => line.endsWith('removed'))).toEqual([]);
    await checkSeat(seat, 'claude');
    expect(newLines()).toEqual([]);

    fs.rmSync(home('skills', 'many'), { recursive: true });
    for (const name of ['big1.md', 'big2.md']) {
      write(home('agents', name), '');
      fs.truncateSync(home('agents', name), 17 * 1024 * 1024);
    }
    fs.chmodSync(group('bunfig.toml'), 0);
    write(home('commands', 'back\\slash.md'), 'x');
    fs.writeFileSync(Buffer.concat([Buffer.from(home('commands', 'z')), Buffer.from([0xff])]), 'x');
    fs.mkdirSync(home('commands', 'shut'), { mode: 0o000 });
    await checkSeat(seat, 'claude');
    const after = newLines();
    expect(after).not.toContain('seat /workspace/agent/bunfig.toml removed');
    const problems = after.filter((line) => line.includes('not fully scanned'));
    expect(problems.sort()).toEqual([
      expect.stringMatching(/agents\/big[12]\.md not fully scanned: more than 32 MB$/),
      'seat /home/node/.claude/commands/back?slash.md not fully scanned: could not be read',
      'seat /home/node/.claude/commands/shut not fully scanned: could not be read',
      'seat /home/node/.claude/commands/z? not fully scanned: could not be read',
      'seat /workspace/agent/bunfig.toml not fully scanned: could not be read',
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
    write(group('.mcp.json'), 'null');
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
    fs.truncateSync(home('agents', 'big.md'), 32 * 1024 * 1024 - 1024);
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
    await checkSeat(seat, 'claude');
    expect(lstat.mock.calls.length).toBeLessThan(2100);
    lstat.mockRestore();
    const reached = newLines()[0].match(/agents\/(\d+\.md) added$/)![1];
    write(home('agents', reached), 'changed');
    await checkSeat(seat, 'claude');
    expect(newLines()).toEqual([`seat /home/node/.claude/agents/${reached} changed`]);
  });

  it('keeps a bounded record of a folder over the limit whose files keep changing names', async () => {
    write(home('skills', 'real', 'SKILL.md'), 'x');
    write(group('bunfig.toml'), 'x');
    await checkSeat(seat, 'claude');
    fs.chmodSync(group('bunfig.toml'), 0);
    for (let round = 0; round < 4; round++) {
      fs.rmSync(home('skills', 'many'), { recursive: true, force: true });
      for (let i = 0; i < 2001; i++) write(home('skills', 'many', `${round}-${i}`), '');
      await checkSeat(seat, 'claude');
    }
    const record = path.join(ROOT, 'data', 'seat-watch', 'records', `${seat.id}.json`);
    // Twice what a scan of folders may hold, and the one named file.
    expect(JSON.parse(fs.readFileSync(record, 'utf-8')).entries.length).toBeLessThanOrEqual(4000 + 1);
    expect(newLines().filter((line) => line.endsWith('removed'))).toEqual([]);
    // What was last seen of a file the watch names is never crowded out.
    fs.rmSync(group('bunfig.toml'));
    await checkSeat(seat, 'claude');
    expect(newLines()).toEqual(['seat /workspace/agent/bunfig.toml removed']);
  });

  it('does not go into a folder whose path is too long', async () => {
    write(home('skills', ...Array<string>(5).fill('d'.repeat(250)), 'f'), 'x');
    await checkSeat(seat, 'claude');
    expect(newLines()).toEqual([expect.stringMatching(/ not fully scanned: path too long$/)]);
  });

  it('records a large JSON file without its settings', async () => {
    write(group('.mcp.json'), '{"mine":1}');
    await checkSeat(seat, 'claude');
    const large = JSON.stringify({ mine: 1, a: Array(500_000).fill(0) });
    write(home('plugins', 'large.json'), large);
    write(group('.mcp.json'), large);
    newLines();
    await checkSeat(seat, 'claude');
    expect(newLines()).toEqual([
      'seat /home/node/.claude/plugins/large.json added',
      'seat /workspace/agent/.mcp.json changed (large file)',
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
    const hostWrite = withSeatWatch(seat, 'claude', () => new Promise<void>((resolve) => (finish = resolve)));
    const unwatched = withSeatWatch(seat, 'codex', async () => {});
    await new Promise((resolve) => setImmediate(resolve));
    finish();
    await Promise.all([hostWrite, unwatched]);
    expect(newLines()).toEqual([]);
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
    expect(newLines()).toEqual(['seat /home/node/.claude/agents/mine.md added']);
  });

  it('says once that it failed, and again when it fails anew', async () => {
    const record = path.join(ROOT, 'data', 'seat-watch', 'records', `${seat.id}.json`);
    const good = fs.readFileSync(record, 'utf-8');
    for (let time = 0; time < 2; time++) {
      write(record, 'not JSON');
      await checkSeat(seat, 'claude');
      await checkSeat(seat, 'claude');
      expect(newLines()).toEqual(["seat scan failed; the host's own log says why"]);
      write(record, good);
      await checkSeat(seat, 'claude');
    }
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
