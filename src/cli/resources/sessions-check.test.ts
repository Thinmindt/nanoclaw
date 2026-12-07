import { spawn } from 'child_process';
import fs from 'fs';
import { createRequire } from 'module';
import path from 'path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual('../../config.js');
  return {
    ...actual,
    DATA_DIR: `${process.env.TEST_TMP}/nanoclaw-test-sessions-check`,
    GROUPS_DIR: `${process.env.TEST_TMP}/nanoclaw-test-sessions-check/groups`,
  };
});

vi.mock('../../container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

const TEST_DIR = `${process.env.TEST_TMP}/nanoclaw-test-sessions-check`;
const ROOT = `${TEST_DIR}/v2-sessions`;

import { closeDb, createAgentGroup, getDb, initTestDb, runMigrations } from '../../db/index.js';
import { createSession, taskThreadId } from '../../db/sessions.js';
import {
  inboundDbPath,
  inboundMailboxDir,
  inboundMoveMarkPath,
  legacyInboundDbPath,
  outboundDbPath,
} from '../../mailbox/sqlite/paths.js';
import { INBOUND_SCHEMA, OUTBOUND_SCHEMA } from '../../mailbox/sqlite/schema.js';
import { migrateDeliveredTable, migrateMessagesInTable } from '../../mailbox/sqlite/session-db.js';
import { initSessionFolder, sessionDir, writeSessionContext } from '../../session-manager.js';
import { dispatch } from '../dispatch.js';
import type { CallerContext } from '../frame.js';
import { schemaShape, shapeLines, shapeOf, type CheckReport } from './sessions-check.js';
import './sessions.js';
import './tasks.js';

const HOST: CallerContext = { caller: 'host' };

function hoursAgo(h: number): string {
  return new Date(Date.now() - h * 3600_000).toISOString();
}

async function addSession(
  group: string,
  id: string,
  { thread = null, status = 'active' }: { thread?: string | null; status?: 'active' | 'closed' } = {},
): Promise<void> {
  await createSession({
    id,
    agent_group_id: group,
    messaging_group_id: null,
    thread_id: thread,
    agent_provider: null,
    status,
    container_status: 'stopped',
    last_active: null,
    created_at: new Date().toISOString(),
  });
  initSessionFolder(group, id);
}

function write(file: string, sql: string, ...params: unknown[]): void {
  const db = new Database(file);
  db.prepare(sql).run(...params);
  db.close();
}

function pendingRow(group: string, id: string, timestamp: string): void {
  write(
    inboundDbPath(group, id),
    "INSERT INTO messages_in (id, seq, kind, timestamp, content) VALUES ('in-1', 2, 'chat', ?, '{}')",
    timestamp,
  );
}

function outRow(group: string, id: string, rowId: string, seq: number, timestamp: string): void {
  write(
    outboundDbPath(group, id),
    "INSERT INTO messages_out (id, seq, timestamp, kind, content) VALUES (?, ?, ?, 'chat', '{}')",
    rowId,
    seq,
    timestamp,
  );
}

async function check(args: Record<string, unknown> = {}) {
  return dispatch({ id: 'req', command: 'sessions-check', args }, HOST);
}

async function report(args: Record<string, unknown> = {}): Promise<{ data: CheckReport; human: string }> {
  const resp = await check(args);
  if (!resp.ok) throw new Error(resp.error.message);
  return { data: resp.data as CheckReport, human: resp.human as string };
}

function texts(data: CheckReport): string[] {
  return data.findings.map((f) => `${f.session} ${f.text}`);
}

/** Every file under the sessions root with its size and mtime. */
function tree(dir: string): Record<string, [number, number]> {
  const out: Record<string, [number, number]> = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    const full = path.join(entry.parentPath, entry.name);
    const stat = fs.statSync(full);
    out[full] = [stat.size, stat.mtimeMs];
  }
  return out;
}

/** Leave `file` with a hot journal, as a writer killed mid-transaction would. */
function hotJournal(file: string): void {
  const db = new Database(file);
  db.pragma('cache_size = 1');
  db.exec('BEGIN');
  for (let i = 0; i < 200; i++) {
    db.prepare("INSERT INTO session_state (key, value, updated_at) VALUES (?, ?, '')").run(`k${i}`, 'x'.repeat(500));
  }
  const saved = `${file}.saved-journal`;
  fs.copyFileSync(`${file}-journal`, saved);
  db.exec('ROLLBACK');
  db.close();
  fs.renameSync(saved, `${file}-journal`);
}

/** Run `code` in a child node process; resolves once it exits. */
function inChild(code: string): { started: Promise<unknown>; exited: Promise<unknown> } {
  const proc = spawn(process.execPath, ['-e', code]);
  return {
    started: new Promise((resolve) => proc.stdout.once('data', resolve)),
    exited: new Promise((resolve) => proc.on('exit', resolve)),
  };
}

const json = JSON.stringify;

describe('ncl sessions check', () => {
  beforeEach(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    fs.mkdirSync(ROOT, { recursive: true });
    await runMigrations(await initTestDb());
    for (const id of ['ag-1', 'ag-2']) {
      await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: new Date().toISOString() });
    }
  });

  afterEach(async () => {
    await closeDb();
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('is refused from an agent seat', async () => {
    const resp = await dispatch(
      { id: 'req', command: 'sessions-check', args: {} },
      { caller: 'agent', agentGroupId: 'ag-1', sessionId: 's-1', messagingGroupId: 'mg-1' },
    );
    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.message).toContain('operator-only');
  });

  it('reports each file: path, bytes, side files, rows per table, the oldest undelivered row', async () => {
    await addSession('ag-1', 's-1');
    pendingRow('ag-1', 's-1', hoursAgo(2));
    outRow('ag-1', 's-1', 'out-delivered', 1, hoursAgo(5));
    outRow('ag-1', 's-1', 'out-waiting', 3, hoursAgo(3));
    write(
      inboundDbPath('ag-1', 's-1'),
      "INSERT INTO delivered (message_out_id, delivered_at) VALUES ('out-delivered', ?)",
      hoursAgo(5),
    );
    fs.writeFileSync(`${outboundDbPath('ag-1', 's-1')}-wal`, '');
    write(outboundDbPath('ag-1', 's-1'), 'CREATE TABLE "odd""name" (a)'); // the agent writes outbound.db

    const { data } = await report();
    const [inbound, outbound] = data.sessions[0].files;
    expect(inbound).toMatchObject({
      file: 'inbound.db',
      path: inboundDbPath('ag-1', 's-1'),
      bytes: fs.statSync(inboundDbPath('ag-1', 's-1')).size,
      sidecars: {},
      rows: { messages_in: 1, delivered: 1, destinations: 0, session_routing: 0 },
    });
    expect(inbound.oldest_undelivered_s).toBeCloseTo(7200, -2);
    expect(outbound).toMatchObject({ file: 'outbound.db', sidecars: { '-wal': 0 } });
    expect(outbound.rows).toMatchObject({ messages_out: 2, 'odd"name': 0 });
    expect(outbound.oldest_undelivered_s).toBeCloseTo(10800, -2);
    expect(texts(data)).toEqual([
      'ag-1/s-1 inbound.db: oldest undelivered row has waited 2h',
      'ag-1/s-1 outbound.db: a -wal file beside it',
      'ag-1/s-1 outbound.db: oldest undelivered row has waited 3h',
    ]);
  });

  it("a legacy inbound file, after the host's lazy migrations, matches INBOUND_SCHEMA", () => {
    const db = new Database(':memory:');
    db.exec(INBOUND_SCHEMA);
    // messages_in and delivered as the first v2 schema made them, before the ALTERs.
    db.exec(`
      DROP TABLE messages_in;
      CREATE TABLE messages_in (
        id TEXT PRIMARY KEY, seq INTEGER UNIQUE, kind TEXT NOT NULL, timestamp TEXT NOT NULL,
        status TEXT DEFAULT 'pending', process_after TEXT, recurrence TEXT, tries INTEGER DEFAULT 0,
        platform_id TEXT, channel_type TEXT, thread_id TEXT, content TEXT NOT NULL
      );
      DROP TABLE delivered;
      CREATE TABLE delivered (message_out_id TEXT PRIMARY KEY, delivered_at TEXT NOT NULL);
    `);
    migrateMessagesInTable(db);
    migrateDeliveredTable(db);
    expect(shapeLines(schemaShape(INBOUND_SCHEMA), shapeOf(db))).toEqual([]);
    db.close();
  });

  it("the container's own session_state and container_state DDL matches OUTBOUND_SCHEMA", () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), 'container/agent-runner/src/mailbox/sqlite/connection.ts'),
      'utf8',
    );
    const ddl = source.match(/CREATE TABLE IF NOT EXISTS (session_state|container_state) \([^;]*?\);/g) ?? [];
    expect(ddl).toHaveLength(2);
    const expected = schemaShape(OUTBOUND_SCHEMA);
    const container = schemaShape(ddl.join('\n'));
    expect(shapeLines(new Map([...container.keys()].map((t) => [t, expected.get(t)!])), container)).toEqual([]);
  });

  it('names a dropped column and a backdated pending row, and nothing else', async () => {
    await addSession('ag-1', 's-1');
    pendingRow('ag-1', 's-1', hoursAgo(48));
    write(inboundDbPath('ag-1', 's-1'), 'ALTER TABLE messages_in DROP COLUMN on_wake');
    await addSession('ag-1', 's-2');
    pendingRow('ag-1', 's-2', hoursAgo(0.5));

    const { data, human } = await report();
    expect(texts(data)).toEqual([
      'ag-1/s-1 inbound.db: messages_in missing column on_wake',
      'ag-1/s-1 inbound.db: oldest undelivered row has waited 2d',
    ]);
    expect(data.anomalies).toBe(2);
    expect(human).toContain(
      'ag-1/s-1 inbound.db: messages_in missing column on_wake [rolling image rebuilds: a file the code no longer matches]',
    );
    expect(human).toContain('ag-1/s-1 inbound.db: oldest undelivered row has waited 2d [mailbox growth:');
    expect(human).toMatch(/^ {2}inbound\.db \d+ B; messages_in 1, .*; oldest undelivered 30m$/m);
  });

  it('lists closed task sessions that keep files, with the command that removes them', async () => {
    const closedTask = async () => {
      const created = await dispatch(
        {
          id: 'c',
          command: 'tasks-create',
          args: { group: 'ag-1', prompt: 'x', process_after: '2999-01-01T00:00:00Z' },
        },
        HOST,
      );
      if (!created.ok) throw new Error(created.error.message);
      const ids = created.data as { series_id: string; session_id: string };
      writeSessionContext('ag-1', ids.session_id, null);
      await getDb().run("UPDATE sessions SET status = 'closed' WHERE id = ?", ids.session_id);
      return ids;
    };
    const { series_id, session_id } = await closedTask();
    // `tasks delete` opens a mailbox only when both files are there.
    const noOutbound = await closedTask();
    fs.rmSync(outboundDbPath('ag-1', noOutbound.session_id));

    await addSession('ag-1', 'no-inbound', { thread: taskThreadId('gone'), status: 'closed' });
    fs.rmSync(inboundMailboxDir({ agentGroupId: 'ag-1', sessionId: 'no-inbound' }), { recursive: true });
    await addSession('ag-1', 'all-gone', { thread: taskThreadId('gone-too'), status: 'closed' });
    fs.rmSync(inboundMailboxDir({ agentGroupId: 'ag-1', sessionId: 'all-gone' }), { recursive: true });
    fs.rmSync(sessionDir('ag-1', 'all-gone'), { recursive: true });
    await addSession('ag-1', 'chat-closed', { status: 'closed' }); // not a task session

    const { data } = await report();
    const noVerb = 'no verb removes this session yet; see nanoclaw-54';
    expect(texts(data).sort()).toEqual(
      [
        `ag-1/no-inbound spent task session; remain: folder, central row; ${noVerb}`,
        `ag-1/${noOutbound.session_id} spent task session; remain: folder, .inbound, .context, central row; ${noVerb}`,
        `ag-1/${session_id} spent task session; remain: folder, .inbound, .context, central row; ` +
          `fix: ncl tasks delete ${series_id} --group ag-1`,
      ].sort(),
    );
    expect(data.spent_task_sessions).toBe(3);
    expect(data.findings.every((f) => f.protects.startsWith('spent task sessions'))).toBe(true);

    // The printed command works from the host on the closed session.
    const deleted = await dispatch({ id: 'd', command: 'tasks-delete', args: { id: series_id, group: 'ag-1' } }, HOST);
    expect(deleted.ok).toBe(true);
    expect((await report()).data.spent_task_sessions).toBe(2);
  });

  it('names orphans both ways and a legacy inbound.db, and skips dot entries', async () => {
    await addSession('ag-1', 's-1');
    writeSessionContext('ag-1', 's-1', null);
    fs.writeFileSync(inboundMoveMarkPath(), '');
    fs.copyFileSync(inboundDbPath('ag-1', 's-1'), legacyInboundDbPath({ agentGroupId: 'ag-1', sessionId: 's-1' }));
    fs.mkdirSync(sessionDir('ag-2', 'ghost'), { recursive: true });
    await createSession({
      id: 'lost',
      agent_group_id: 'ag-2',
      messaging_group_id: null,
      thread_id: null,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: new Date().toISOString(),
    });

    const { data } = await report();
    expect(texts(data)).toEqual([
      'ag-1/s-1 a legacy inbound.db left in the session folder',
      'ag-2/ghost session folder with no central row',
      'ag-2/lost active central row with no session folder',
    ]);
    expect(data.sessions.map((s) => `${s.session} ${s.status}`)).toEqual([
      'ag-1/s-1 active',
      'ag-2/ghost no central row',
      'ag-2/lost active',
    ]);
    expect((await report({ group: 'ag-1' })).data.sessions.map((s) => s.session)).toEqual(['ag-1/s-1']);
  });

  it('writes nothing: every file keeps its size and mtime', async () => {
    await addSession('ag-1', 's-1');
    pendingRow('ag-1', 's-1', hoursAgo(2));
    outRow('ag-1', 's-1', 'out-1', 1, hoursAgo(2));
    await addSession('ag-1', 'task', { thread: taskThreadId('t'), status: 'closed' });
    // A writer that died mid-transaction: a read-write open would roll its journal back.
    await addSession('ag-1', 'hot');
    hotJournal(outboundDbPath('ag-1', 'hot'));
    const before = tree(ROOT);

    const { data } = await report();
    expect(tree(ROOT)).toEqual(before);
    expect(texts(data)).toContain('ag-1/hot outbound.db: error: attempt to write a readonly database');
  });

  it('fails the whole run, naming the path, when the sessions root or the central DB cannot be read', async () => {
    await getDb().run('ALTER TABLE sessions RENAME TO sessions_moved');
    const noTable = await check();
    expect(noTable.ok).toBe(false);
    if (!noTable.ok) expect(noTable.error.message).toMatch(/^central DB unreadable at \S+: no such table: sessions/);

    fs.rmSync(ROOT, { recursive: true });
    const noRoot = await check();
    expect(noRoot.ok).toBe(false);
    if (!noRoot.ok) expect(noRoot.error.message).toBe(`no sessions root at ${ROOT}`);
  });

  it('reports one unreadable file as one error line and still prints the rest', async () => {
    await addSession('ag-1', 'bad-in');
    await addSession('ag-1', 'bad-out');
    await addSession('ag-1', 'good');
    fs.writeFileSync(inboundDbPath('ag-1', 'bad-in'), 'not a database');
    outRow('ag-1', 'bad-in', 'out-1', 1, hoursAgo(3)); // undelivered or not: unknown without inbound.db
    fs.writeFileSync(outboundDbPath('ag-1', 'bad-out'), 'not a database');
    // Files that open but lack a column the age reads need: the poll loop's "no such column".
    await addSession('ag-1', 'old-in');
    write(inboundDbPath('ag-1', 'old-in'), 'DROP INDEX idx_messages_in_trigger_seq');
    write(inboundDbPath('ag-1', 'old-in'), 'ALTER TABLE messages_in DROP COLUMN trigger');
    await addSession('ag-1', 'old-out');
    write(outboundDbPath('ag-1', 'old-out'), 'ALTER TABLE messages_out DROP COLUMN deliver_after');

    const { data, human } = await report();
    expect(texts(data)).toEqual([
      'ag-1/bad-in inbound.db: error: file is not a database',
      'ag-1/bad-out outbound.db: error: file is not a database',
      'ag-1/old-in inbound.db: messages_in missing column trigger',
      'ag-1/old-in inbound.db: error: no such column: trigger',
      'ag-1/old-out outbound.db: messages_out missing column deliver_after',
      'ag-1/old-out outbound.db: error: no such column: deliver_after',
    ]);
    expect(human).toMatch(/^ {2}inbound\.db 14 B; rows unread$/m);
    expect(data.sessions.find((s) => s.session === 'ag-1/good')?.files).toHaveLength(2);
  });

  it('retries a read that lands mid-write (a live journal, a torn page) until the writer finishes', async () => {
    // Sessions are read in key order: the torn page first (healed at 200 ms), then the journal (at 400 ms).
    await addSession('ag-1', 's-1');
    await addSession('ag-1', 's-2');
    const torn = outboundDbPath('ag-1', 's-1');
    const intact = `${torn}.intact`;
    fs.copyFileSync(torn, intact);
    const bytes = fs.readFileSync(torn);
    bytes.fill(0, 4096, 8192); // page 2, the first table's root
    fs.writeFileSync(torn, bytes);
    const journaled = outboundDbPath('ag-1', 's-2');
    hotJournal(journaled);
    const writer = inChild(
      `const fs = require('fs'); console.log('started'); ` +
        `setTimeout(() => fs.copyFileSync(${json(intact)}, ${json(torn)}), 200); ` +
        `setTimeout(() => fs.rmSync(${json(`${journaled}-journal`)}), 400)`,
    );
    await writer.started;

    const { data, human } = await report();
    await writer.exited;
    expect(texts(data)).toEqual([]);
    expect(data.sessions[1].files[1].rows).toMatchObject({ session_state: 0 });
    expect(data.sessions[1].files.map((f) => f.oldest_undelivered_s)).toEqual([null, null]);
    expect(human).toMatch(/^ {2}outbound\.db \d+ B, -journal \d+ B; .*; oldest undelivered none$/m);
  });

  it("waits for a writer's lock instead of failing", async () => {
    await addSession('ag-1', 's-1');
    const sqlite = createRequire(import.meta.url).resolve('better-sqlite3');
    const writer = inChild(
      `const db = new (require(${json(sqlite)}))(${json(outboundDbPath('ag-1', 's-1'))}); ` +
        `db.exec('BEGIN EXCLUSIVE'); console.log('locked'); setTimeout(() => db.exec('COMMIT'), 300)`,
    );
    await writer.started;

    const { data } = await report();
    await writer.exited;
    expect(texts(data)).toEqual([]);
  });
});
