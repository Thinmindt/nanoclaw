/**
 * `ncl restart warn` and `end` through the real command barrel and dispatch, against real session
 * mailboxes: which seats count as working, and that the warning lands in the seat's own session. The one
 * fake is which containers run. Delete the barrel line and these go red.
 */
import fs from 'fs';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_DIR = `${process.env.TEST_TMP}/restart-command`;
vi.mock('../../config.js', async () => ({
  ...(await vi.importActual('../../config.js')),
  DATA_DIR: `${process.env.TEST_TMP}/restart-command`,
  GROUPS_DIR: `${process.env.TEST_TMP}/restart-command/groups`,
}));
const running = vi.hoisted(() => new Set<string>());
vi.mock('../../container-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../container-runner.js')>()),
  isContainerRunning: (id: string) => running.has(id),
  wakeContainer: vi.fn().mockResolvedValue(true),
}));

import { stopHostModules } from '../../host-lifecycle.js';
import { closeDb, createAgentGroup, initTestDb, runMigrations } from '../../db/index.js';
import { createSession } from '../../db/sessions.js';
import { inboundDbPath, outboundDbPath } from '../../mailbox/sqlite/paths.js';
import { playgroundRuns, restartRefusal } from '../../restart-warning.js';
import { initSessionFolder } from '../../session-manager.js';
import '../commands/index.js';
import { dispatch } from '../dispatch.js';
import type { CallerContext } from '../frame.js';
import { SocketTransport } from '../socket-client.js';
import { startCliServer, stopCliServer } from '../socket-server.js';

const HOST: CallerContext = { caller: 'host' };
const ncl = (command: string, args: Record<string, unknown> = {}, ctx: CallerContext = HOST) =>
  dispatch({ id: 'x', command, args }, ctx);

/** A seat whose container may be running, may have picked a message up and may count running work. */
async function seat(
  name: string,
  { runs, claims, work }: { runs: boolean; claims: boolean; work?: number },
): Promise<void> {
  const created_at = new Date().toISOString();
  await createAgentGroup({ id: name, name, folder: name.toLowerCase(), agent_provider: null, created_at });
  await createSession({
    id: `s-${name}`,
    agent_group_id: name,
    messaging_group_id: null,
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'running',
    last_active: null,
    created_at,
  });
  initSessionFolder(name, `s-${name}`);
  if (runs) running.add(`s-${name}`);
  if (claims) outbound(name, "INSERT INTO processing_ack VALUES ('m1', 'processing', datetime('now'))");
  if (work !== undefined) outbound(name, `INSERT INTO session_state VALUES ('running_work', '${work}', '')`);
}

function outbound(name: string, sql: string): void {
  const db = new Database(outboundDbPath(name, `s-${name}`));
  db.exec(sql);
  db.close();
}

function inbox(name: string): string[] {
  const db = new Database(inboundDbPath(name, `s-${name}`), { readonly: true });
  const rows = db.prepare('SELECT content FROM messages_in ORDER BY seq').all() as { content: string }[];
  db.close();
  return rows.map((r) => (JSON.parse(r.content) as { text: string }).text);
}

beforeEach(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  running.clear();
  await runMigrations(await initTestDb());
});
afterEach(async () => {
  await ncl('restart-end');
  await closeDb();
});

describe('ncl restart', () => {
  it('warns the seat with a message in hand in its own session, no idle or stopped one, and tells it when it is over', async () => {
    await seat('Working', { runs: true, claims: true });
    await seat('Idle', { runs: true, claims: false });
    await seat('Stopped', { runs: false, claims: true });
    const warning = ncl('restart-warn', { for: 'gateway', reason: 'an upgrade' });
    await vi.waitFor(() => expect(inbox('Working')).toEqual([expect.stringMatching(/in \d+ seconds: an upgrade/)]));
    outbound('Working', "UPDATE processing_ack SET status = 'completed'");
    expect(await warning).toMatchObject({
      ok: true,
      human: 'Clear to restart the OneCLI gateway.\nWorking: Working\nWarned: Working',
    });
    expect(await ncl('restart-end')).toMatchObject({
      human: 'The restart warning is off.\nTold: Working\nCould not tell: none',
    });
    expect(inbox('Working')).toHaveLength(2);
    expect([inbox('Idle'), inbox('Stopped')]).toEqual([[], []]);
  }, 20_000);

  it('warns a seat that has answered but left a helper running, and waits until its count is 0', async () => {
    await seat('Helped', { runs: true, claims: false, work: 1 });
    const warning = ncl('restart-warn', { for: 'gateway', reason: 'an upgrade' });
    await vi.waitFor(() => expect(inbox('Helped')).toEqual([expect.stringMatching(/in \d+ seconds/)]));
    outbound('Helped', "UPDATE session_state SET value = '0'");
    expect(await warning).toMatchObject({
      human: 'Clear to restart the OneCLI gateway.\nWorking: Helped\nWarned: Helped',
    });
  }, 20_000);

  it('takes a running seat whose claims cannot be read as working', async () => {
    await seat('Unreadable', { runs: true, claims: false });
    outbound('Unreadable', 'DROP TABLE processing_ack');
    void ncl('restart-warn', { for: 'gateway', reason: 'an upgrade' });
    await vi.waitFor(() => expect(inbox('Unreadable')).toHaveLength(1));
  });

  it('warns no seat of a host restart', async () => {
    await seat('Working', { runs: true, claims: true });
    expect(await ncl('restart-warn', { for: 'host', reason: 'a deploy' })).toMatchObject({
      human: 'Clear to restart the NanoClaw host.\nWorking: none\nWarned: none',
    });
    expect(inbox('Working')).toEqual([]);
  });

  it.each([
    ['--for', { for: 'onecli', reason: 'x' }],
    ['--reason', { for: 'host', reason: true }],
  ])('refuses a bad %s and puts no hold on', async (flag, args) => {
    expect(JSON.stringify(await ncl('restart-warn', args))).toContain(flag);
    expect(await ncl('restart-end')).toMatchObject({ ok: false });
  });

  it('does not hold up a host that is stopped while a warning waits', async () => {
    const socket = `${TEST_DIR}/ncl.sock`;
    fs.mkdirSync(TEST_DIR, { recursive: true });
    await startCliServer(socket);
    playgroundRuns.set('r1', {
      seat: 'Seat',
      sessionId: 's',
      startedAt: 0,
      timeoutS: 60,
      gpu: false,
      warned: true,
      result: Promise.resolve({ held: false }),
    });
    try {
      const answer = new SocketTransport(socket).sendFrame({
        id: 'w',
        command: 'restart-warn',
        args: { for: 'host', reason: 'a deploy' },
      });
      await vi.waitFor(() => expect(restartRefusal()).not.toBeNull());
      await stopHostModules();
      // Agents' calls are still answered here, until the process ends.
      expect(restartRefusal()).not.toBeNull();
      await stopCliServer();
      expect(await answer).toMatchObject({ error: { message: expect.stringContaining('Not clear to restart') } });
    } finally {
      playgroundRuns.clear();
    }
  });

  it('is refused to an agent', async () => {
    const agent: CallerContext = { caller: 'agent', sessionId: 's', agentGroupId: 'a', messagingGroupId: 'm' };
    for (const command of ['restart-warn', 'restart-end']) {
      expect(JSON.stringify(await ncl(command, { for: 'host', reason: 'x' }, agent))).toContain('operator-only');
    }
  });
});
