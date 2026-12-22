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
import { createSession, taskThreadId, TASKS_SYSTEM_THREAD_ID } from '../../db/sessions.js';
import {
  inboundDbPath,
  inboundMailboxDir,
  inboundMoveMarkPath,
  legacyInboundDbPath,
  outboundDbPath,
} from '../../mailbox/sqlite/paths.js';
import { INBOUND_SCHEMA, OUTBOUND_SCHEMA } from '../../mailbox/sqlite/schema.js';
import { countDueMessages, migrateDeliveredTable, migrateMessagesInTable } from '../../mailbox/sqlite/session-db.js';
import { initSessionFolder, sessionDir, writeSessionContext } from '../../session-manager.js';
import { dispatch } from '../dispatch.js';
import type { CallerContext } from '../frame.js';
import {
  classifySession,
  DUE_INBOUND,
  schemaShape,
  shapeLines,
  shapeOf,
  type CheckReport,
  type SessionFacts,
} from './sessions-check.js';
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
  db.exec('BEGIN; CREATE TABLE hot (v)');
  for (let i = 0; i < 200; i++) db.prepare('INSERT INTO hot VALUES (?)').run('x'.repeat(500));
  const saved = `${file}.saved-journal`;
  fs.copyFileSync(`${file}-journal`, saved);
  db.exec('ROLLBACK');
  db.close();
  fs.renameSync(saved, `${file}-journal`);
}

/** Put a real -wal beside a DELETE-mode `file`: one write from a WAL-mode copy of it. */
function strayWal(file: string): void {
  const copy = `${file}.wal-source`;
  fs.copyFileSync(file, copy);
  const db = new Database(copy);
  db.pragma('journal_mode = WAL');
  db.pragma('wal_autocheckpoint = 0');
  db.exec("INSERT INTO session_state (key, value, updated_at) VALUES ('k', 'v', '')");
  fs.copyFileSync(`${copy}-wal`, `${file}-wal`);
  db.close();
  fs.rmSync(copy);
}

/** Run `code` in a child node process. `exited` resolves with everything it printed. */
function inChild(code: string): { started: Promise<unknown>; exited: Promise<string> } {
  const proc = spawn(process.execPath, ['-e', code]);
  let out = '';
  proc.stdout.on('data', (chunk) => (out += chunk));
  return {
    started: new Promise((resolve) => proc.stdout.once('data', resolve)),
    exited: new Promise((resolve) => proc.on('exit', () => resolve(out))),
  };
}

/** The times a child printed with `Date.now()`, as numbers. */
function printedTimes(out: string): number[] {
  return (out.match(/\d{13}/g) ?? []).map(Number);
}

const HOT_JOURNAL =
  'error: a hot journal beside it (a write still in progress, or one cut off); the next read-write open rolls it back';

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
    vi.useRealTimers();
    vi.restoreAllMocks();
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

  it('is hidden from suggestions, and its own help names --group', async () => {
    const typo = await dispatch({ id: 'req', command: 'sesions-check', args: {} }, HOST);
    expect(typo.ok).toBe(false);
    if (!typo.ok) expect(typo.error.message).not.toContain('sessions-check');
    const help = await dispatch({ id: 'req', command: 'sessions-check', args: { help: true } }, HOST);
    expect(help.ok && help.human).toContain('--group');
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
    // Rows that are not waiting: handled, context only (no wake), or not due yet.
    const inRow =
      "INSERT INTO messages_in (id, seq, kind, timestamp, content, status, trigger, process_after) VALUES (?, ?, 'chat', ?, '{}', ?, ?, ?)";
    write(inboundDbPath('ag-1', 's-1'), inRow, 'in-done', 4, hoursAgo(5), 'completed', 1, null);
    write(inboundDbPath('ag-1', 's-1'), inRow, 'in-context', 6, hoursAgo(4), 'pending', 0, null);
    // Waiting, but only since it fell due: its wait counts from process_after / deliver_after.
    write(inboundDbPath('ag-1', 's-1'), inRow, 'in-due-later', 8, hoursAgo(6), 'pending', 1, hoursAgo(0.5));
    write(
      outboundDbPath('ag-1', 's-1'),
      "INSERT INTO messages_out (id, seq, timestamp, deliver_after, kind, content) VALUES ('out-due-later', 5, ?, ?, 'chat', '{}')",
      hoursAgo(6),
      hoursAgo(0.5),
    );
    await addSession('ag-1', 's-2');
    write(inboundDbPath('ag-1', 's-2'), inRow, 'in-later', 2, hoursAgo(1), 'pending', 1, hoursAgo(-1));
    write(
      outboundDbPath('ag-1', 's-2'),
      "INSERT INTO messages_out (id, seq, timestamp, deliver_after, kind, content) VALUES ('out-later', 1, ?, ?, 'chat', '{}')",
      hoursAgo(1),
      hoursAgo(-1),
    );
    await addSession('ag-1', 's-3');
    fs.writeFileSync(`${outboundDbPath('ag-1', 's-3')}-wal`, '');
    // The agent writes outbound.db, table names included.
    write(outboundDbPath('ag-1', 's-1'), 'CREATE TABLE "odd""name\n  ag-1/s-9 forged" (a)');

    const { data, human } = await report();
    const [inbound, outbound] = data.sessions[0].files;
    expect(inbound).toMatchObject({
      file: 'inbound.db',
      path: inboundDbPath('ag-1', 's-1'),
      bytes: fs.statSync(inboundDbPath('ag-1', 's-1')).size,
      sidecars: {},
      rows: { messages_in: 4, delivered: 1, destinations: 0, session_routing: 0 },
    });
    expect(inbound.oldest_undelivered_s).toBeCloseTo(7200, -2);
    expect(outbound.rows).toMatchObject({ messages_out: 3, 'odd"name\n  ag-1/s-9 forged': 0 });
    expect(outbound.oldest_undelivered_s).toBeCloseTo(10800, -2);
    expect(data.sessions[1].files.map((f) => f.oldest_undelivered_s)).toEqual([null, null]);
    expect(data.sessions[2].files[1]).toMatchObject({ file: 'outbound.db', sidecars: { '-wal': 0 } });
    expect(texts(data)).toEqual([
      'ag-1/s-1 inbound.db: oldest undelivered row has waited 2h',
      'ag-1/s-1 outbound.db: oldest undelivered row has waited 3h',
      'ag-1/s-3 outbound.db: a -wal file beside it; not read, since opening it can create a -shm',
    ]);
    expect(human).not.toMatch(/^ {2}ag-1\/s-9/m);
    expect(human).toMatch(/^ {2}outbound\.db .*; oldest undelivered none$/m);
  });

  it('prints one line per missing table, missing column and extra column', () => {
    const expected = new Map([
      ['a', ['x', 'y']],
      ['b', ['z']],
    ]);
    expect(shapeLines(expected, new Map([['a', ['x', 'w']]]))).toEqual([
      'a missing column y',
      'a extra column w',
      'missing table b',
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
    // Columns the container adds to older files by ALTER are in the shape too.
    const altered = [...source.matchAll(/ALTER TABLE (session_state|container_state) ADD COLUMN (\w+)/g)];
    expect(altered.length).toBeGreaterThan(0);
    for (const [, table, column] of altered) expect(expected.get(table)).toContain(column);
  });

  it("counts as due exactly the inbound rows the host's countDueMessages counts", () => {
    const db = new Database(':memory:');
    db.exec(INBOUND_SCHEMA);
    const insert = db.prepare(
      "INSERT INTO messages_in (id, seq, kind, timestamp, content, status, trigger, process_after) VALUES (?, ?, ?, ?, '{}', ?, ?, ?)",
    );
    let seq = 0;
    for (const kind of ['chat', 'system']) {
      for (const status of ['pending', 'completed']) {
        for (const trigger of [0, 1]) {
          for (const after of [null, hoursAgo(1), hoursAgo(-1)])
            insert.run(`m${seq}`, (seq += 2), kind, hoursAgo(2), status, trigger, after);
        }
      }
    }
    expect(countDueMessages(db)).toBe(2);
    expect(db.prepare(`SELECT COUNT(*) FROM messages_in WHERE ${DUE_INBOUND}`).pluck().get()).toBe(2);
    db.close();
  });

  it('classifies a session from plain facts: status, leftovers, spent sessions and the fix', () => {
    const base: SessionFacts = {
      session: 's',
      row: { status: 'closed', thread_id: taskThreadId('ser') },
      folder: true,
      inboundDir: true,
      context: true,
      outbound: true,
      legacyInbound: false,
      taskRow: true,
      inboundHot: false,
    };
    const v = (over: Partial<SessionFacts>) => {
      const r = classifySession({ ...base, ...over });
      return [r.status, r.spent, ...r.notes.map((n) => n.text)];
    };
    const spent = (end: string, remain = 'folder, .inbound, .context') =>
      `spent task session; remain: ${remain}, central row; ${end}`;
    const fix = 'fix: ncl tasks delete ser --session s';
    const notRead = 'inbound.db not read, see its own line';
    const noVerb = 'no verb removes this session yet; see nanoclaw-54';
    const legacyThread = { status: 'closed', thread_id: TASKS_SYSTEM_THREAD_ID };

    expect(v({})).toEqual(['closed task', true, spent(fix)]);
    // A hot journal on inbound.db: delete's read-write open rolls it back, then finds the row.
    expect(v({ taskRow: undefined, inboundHot: true })).toEqual(['closed task', true, spent(fix)]);
    expect(v({ taskRow: undefined })).toEqual(['closed task', true, spent(notRead)]);
    expect(v({ taskRow: false })).toEqual(['closed task', true, spent(noVerb)]);
    expect(v({ outbound: false })).toEqual(['closed task', true, spent(noVerb)]);
    expect(v({ row: legacyThread, taskRow: undefined, inboundHot: true })).toEqual([
      'closed task',
      true,
      spent(notRead),
    ]);
    expect(v({ folder: false })).toEqual(['closed task', true, spent(fix, '.inbound, .context')]);
    expect(v({ inboundDir: false })).toEqual(['closed task', true, spent(fix, 'folder, .context')]);
    expect(v({ context: false })).toEqual(['closed task', true, spent(fix, 'folder, .inbound')]);
    expect(v({ folder: false, inboundDir: false, context: false })).toEqual(['closed task', false]);
    expect(v({ row: { status: 'closed', thread_id: null } })).toEqual(['closed', false]);
    expect(v({ row: { status: 'active', thread_id: taskThreadId('ser') } })).toEqual(['active task', false]);
    expect(v({ row: { status: 'active', thread_id: null }, folder: false })).toEqual([
      'active',
      false,
      'active central row with no session folder',
    ]);
    expect(v({ row: undefined })).toEqual(['no central row', false, 'session folder with no central row']);
    expect(v({ row: { status: 'active', thread_id: null }, legacyInbound: true })).toEqual([
      'active',
      false,
      'a legacy inbound.db left in the session folder',
    ]);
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
    await addSession('ag-1', 'chat-closed', { status: 'closed' }); // keeps its files, but not a task session
    // A newer task session in the same group whose inbound.db is broken.
    const broken = await closedTask();
    fs.writeFileSync(inboundDbPath('ag-1', broken.session_id), 'not a database');

    const { data } = await report();
    expect(data.sessions.find((b) => b.session === `ag-1/${session_id}`)!.status).toBe('closed task');
    // The printed command works from the host on the closed session, past the broken one.
    const fix = data.findings.find((f) => f.session === `ag-1/${session_id}`)!.text;
    const [, id, flag, value] = fix.match(/fix: ncl tasks delete (\S+) --(group|session) (\S+)$/)!;
    const deleted = await dispatch({ id: 'd', command: 'tasks-delete', args: { id, [flag]: value } }, HOST);
    expect(deleted.ok).toBe(true);

    const noVerb = 'no verb removes this session yet; see nanoclaw-54';
    const remain = 'spent task session; remain: folder, .inbound, .context, central row;';
    expect(texts(data).sort()).toEqual(
      [
        `ag-1/no-inbound spent task session; remain: folder, central row; ${noVerb}`,
        `ag-1/${noOutbound.session_id} ${remain} ${noVerb}`,
        `ag-1/${session_id} ${remain} fix: ncl tasks delete ${series_id} --session ${session_id}`,
        `ag-1/${broken.session_id} inbound.db: error: file is not a database`,
        `ag-1/${broken.session_id} ${remain} inbound.db not read, see its own line`,
      ].sort(),
    );
    expect(data.spent_task_sessions).toBe(4);
    expect((await report()).data.spent_task_sessions).toBe(3);
  });

  it('a spent session with a hot journal on inbound.db: one retry window, then the delete that rolls it back', async () => {
    const created = await dispatch(
      { id: 'c', command: 'tasks-create', args: { group: 'ag-1', prompt: 'x', process_after: '2999-01-01T00:00:00Z' } },
      HOST,
    );
    if (!created.ok) throw new Error(created.error.message);
    const { series_id, session_id } = created.data as { series_id: string; session_id: string };
    await getDb().run("UPDATE sessions SET status = 'closed' WHERE id = ?", session_id);
    hotJournal(inboundDbPath('ag-1', session_id)); // a host killed mid-write, after the close

    // The retry window waits without holding the host's thread: delivery polls run through it.
    const ticks = [Date.now()];
    const timer = setInterval(() => ticks.push(Date.now()), 10);
    const { data } = await report();
    clearInterval(timer);
    ticks.push(Date.now());
    const gaps = ticks.slice(1).map((t, i) => t - ticks[i]);
    expect(Math.max(...gaps), 'longest time the host thread was held').toBeLessThan(500);
    expect(texts(data)).toEqual([
      `ag-1/${session_id} inbound.db: ${HOT_JOURNAL}`,
      `ag-1/${session_id} spent task session; remain: folder, .inbound, central row; ` +
        `fix: ncl tasks delete ${series_id} --session ${session_id}`,
    ]);
    const deleted = await dispatch(
      { id: 'd', command: 'tasks-delete', args: { id: series_id, session: session_id } },
      HOST,
    );
    expect(deleted.ok).toBe(true);
    expect((await report()).data.spent_task_sessions).toBe(0);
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
    // A -wal beside a DELETE-mode file: a read-only open beside a non-empty -wal creates a -shm.
    strayWal(outboundDbPath('ag-1', 's-1'));
    // A WAL-mode file closed cleanly: no -wal beside it, but a read-only open would create one.
    await addSession('ag-1', 'wal');
    const walMode = new Database(outboundDbPath('ag-1', 'wal'));
    walMode.pragma('journal_mode = WAL');
    walMode.close();
    const before = tree(ROOT);

    const { data, human } = await report();
    expect(tree(ROOT)).toEqual(before);
    expect(human).toMatch(/^ {2}outbound\.db \d+ B, -journal \d+ B; rows unread$/m);
    expect(texts(data)).toContain('ag-1/wal outbound.db: in WAL mode; not read, since opening it can create a -wal');
  });

  it('takes only directories for groups and sessions', async () => {
    await addSession('ag-1', 's-1');
    fs.writeFileSync(path.join(ROOT, 'backup.tar'), '');
    fs.writeFileSync(path.join(ROOT, 'ag-1', 'notes.txt'), '');
    const { data } = await report();
    expect(data.sessions.map((s) => s.session)).toEqual(['ag-1/s-1']);
    expect(texts(data)).toEqual([]);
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
    // Files that do not open at all: the agent can chmod its outbound.db, or put a folder in its place.
    await addSession('ag-1', 'shut');
    fs.chmodSync(outboundDbPath('ag-1', 'shut'), 0);
    await addSession('ag-1', 'void');
    fs.rmSync(outboundDbPath('ag-1', 'void'));
    fs.mkdirSync(outboundDbPath('ag-1', 'void'));
    // Nor does one the folder will not stat: outbound.db pointed at itself through a symlink.
    await addSession('ag-1', 'loop');
    const loop = outboundDbPath('ag-1', 'loop');
    fs.rmSync(loop);
    fs.symlinkSync('outbound.db', loop);
    // A file deleted after the folder was listed, as a `tasks delete` can do mid-scan, is simply not reported.
    await addSession('ag-1', 'went');
    const went = outboundDbPath('ag-1', 'went');
    const statSync = fs.statSync;
    vi.spyOn(fs, 'statSync').mockImplementation(((p: fs.PathLike, o?: fs.StatSyncOptions) => {
      if (p !== went) return statSync(p, o);
      if (o?.throwIfNoEntry === false) return undefined;
      throw Object.assign(new Error(`ENOENT: no such file or directory, stat '${went}'`), { code: 'ENOENT' });
    }) as typeof fs.statSync);

    const { data, human } = await report();
    expect(texts(data)).toEqual([
      'ag-1/bad-in inbound.db: error: file is not a database',
      'ag-1/bad-out outbound.db: error: file is not a database',
      `ag-1/loop outbound.db: error: ELOOP: too many symbolic links encountered, stat '${loop}'`,
      'ag-1/old-in inbound.db: messages_in missing column trigger',
      'ag-1/old-in inbound.db: error: no such column: trigger',
      'ag-1/old-out outbound.db: messages_out missing column deliver_after',
      'ag-1/old-out outbound.db: error: no such column: deliver_after',
      'ag-1/shut outbound.db: error: unable to open database file',
      'ag-1/void outbound.db: error: disk I/O error',
    ]);
    expect(human).toMatch(/^ {2}inbound\.db 14 B; rows unread$/m);
    expect(data.sessions.find((s) => s.session === 'ag-1/old-out')?.files[1].oldest_undelivered_s).toBeUndefined();
    expect(data.sessions.find((s) => s.session === 'ag-1/good')?.files).toHaveLength(2);
    expect(data.sessions.find((s) => s.session === 'ag-1/went')?.files.map((f) => f.file)).toEqual(['inbound.db']);
  });

  it('retries a read that lands mid-write (a live journal, a torn page) until the writer finishes', async () => {
    // Sessions are read in key order: the torn page first (healed at 50 ms), then the journal (at 100 ms).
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
    // The writer finishes on fake timers that also run the retry's waits, so each write lands a few retries in
    // however loaded the machine is; a retry that holds the thread never lets them fire, and fails at its deadline.
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    let healed = 0;
    setTimeout(() => {
      fs.copyFileSync(intact, torn);
      healed += 1;
    }, 50);
    setTimeout(() => {
      fs.rmSync(`${journaled}-journal`);
      healed += 1;
    }, 100);

    const pending = report();
    await vi.runAllTimersAsync();
    const { data } = await pending;
    expect(healed, 'both writes finished while the check retried').toBe(2);
    expect(texts(data)).toEqual([]);
  });

  it("waits for a writer's lock instead of failing", async () => {
    await addSession('ag-1', 's-1');
    const sqlite = createRequire(import.meta.url).resolve('better-sqlite3');
    const writer = inChild(
      `const db = new (require(${json(sqlite)}))(${json(outboundDbPath('ag-1', 's-1'))}); ` +
        `db.exec('BEGIN EXCLUSIVE'); console.log('locked'); ` +
        `setTimeout(() => { db.exec('COMMIT'); console.log(Date.now()); }, 300)`,
    );
    await writer.started;

    const started = Date.now();
    const { data } = await report();
    const [committed] = printedTimes(await writer.exited);
    expect(started, 'the check started after the commit, so it waited on no lock').toBeLessThan(committed);
    expect(texts(data)).toEqual([]);
  });
});
