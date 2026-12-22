/**
 * `ncl sessions check`: a read-only report on every session's mailbox files.
 *
 * Answers three questions: which files are at which schema shape (a rolling
 * image rebuild can leave a file the code no longer matches), how large they
 * are and how long their oldest undelivered row has waited (mailboxes grow
 * without bound), and which closed task sessions still hold their files.
 *
 * Every file is opened directly with `{ readonly: true }`: never through
 * openInboundDb (it sets the journal mode) or the mailbox layer's session()
 * (it runs the lazy ALTERs). The scan is synchronous and holds the host until it
 * ends, except while a retry on a file caught mid-write waits between tries.
 * What the reads find is decided on by classifySession, a pure function.
 */
import fs from 'fs';
import path from 'path';

import Database from 'better-sqlite3';

import { CENTRAL_DB_PATH } from '../../config.js';
import { getDb } from '../../db/connection.js';
import { isTaskThread, TASKS_SYSTEM_THREAD_ID } from '../../db/sessions.js';
import {
  inboundDbPath,
  inboundMailboxDir,
  legacyInboundDbPath,
  outboundDbPath,
  sessionsRootDir,
} from '../../mailbox/sqlite/paths.js';
import { INBOUND_SCHEMA, OUTBOUND_SCHEMA } from '../../mailbox/sqlite/schema.js';
import { getDeliveredIds, getDueOutboundMessages } from '../../mailbox/sqlite/session-db.js';
import { sessionContextPath } from '../../session-manager.js';

/** A row that has waited this long to be handled or delivered is named as a finding. */
export const AGED_AFTER_S = 3600;

const PROTECTS = {
  shape: 'rolling image rebuilds: a file the code no longer matches',
  growth: 'mailbox growth: rows that wait, files every read scans',
  wal: 'cross-mount reads: session files stay in DELETE journal mode',
  spent: 'spent task sessions: closed by status, files kept',
  leftover: 'files and rows that no longer belong to each other',
  unreadable: 'a session file the check could not read',
};

export interface Finding {
  session: string;
  text: string;
  protects: string;
}

interface FileBlock {
  file: string;
  path: string;
  bytes: number;
  /** Journal files beside the database, by suffix, in bytes. */
  sidecars: Record<string, number>;
  rows?: Record<string, number>;
  /** Seconds since the oldest undelivered row became due; null when none waits. */
  oldest_undelivered_s?: number | null;
}

interface SessionBlock {
  session: string;
  status: string;
  files: FileBlock[];
}

export interface CheckReport {
  root: string;
  sessions: SessionBlock[];
  findings: Finding[];
  spent_task_sessions: number;
  anomalies: number;
}

interface SessionRow {
  id: string;
  agent_group_id: string;
  thread_id: string | null;
  status: string;
}

/** What the reads found for one session: plain values, decided on by classifySession. */
export interface SessionFacts {
  /** The session id. */
  session: string;
  row?: { status: string; thread_id: string | null };
  folder: boolean;
  inboundDir: boolean;
  context: boolean;
  outbound: boolean;
  legacyInbound: boolean;
  /** Whether inbound.db holds the task row `tasks delete` looks up; undefined when inbound.db was not read. */
  taskRow: boolean | undefined;
  /** inbound.db was left with a hot journal after the retry window. */
  inboundHot: boolean;
}

export interface Verdict {
  status: string;
  notes: Array<{ text: string; protects: string }>;
  spent: boolean;
}

/** The series a task session's thread names. The legacy shared thread `system:tasks` gives '', which no task row matches. */
function seriesOf(thread: string | null): string {
  return isTaskThread(thread) ? thread!.slice(`${TASKS_SYSTEM_THREAD_ID}:`.length) : '';
}

/** A session's status label and its findings beyond the per-file ones: leftovers, orphans, spent task sessions. */
export function classifySession(f: SessionFacts): Verdict {
  const task = isTaskThread(f.row?.thread_id ?? null);
  const notes: Verdict['notes'] = [];
  const note = (text: string, protects: string) => notes.push({ text, protects });
  let spent = false;

  if (f.legacyInbound) note('a legacy inbound.db left in the session folder', PROTECTS.leftover);
  if (!f.row) note('session folder with no central row', PROTECTS.leftover);
  else if (f.row.status === 'active' && !f.folder) note('active central row with no session folder', PROTECTS.leftover);
  else if (f.row.status === 'closed' && task) {
    const remain = [f.folder && 'folder', f.inboundDir && '.inbound', f.context && '.context'].filter(Boolean);
    if (remain.length > 0) {
      spent = true;
      const series = seriesOf(f.row.thread_id);
      // `tasks delete` reaches a closed session through its task row, and opens a mailbox only when both files
      // are there; its read-write open of inbound.db rolls a hot journal back before the lookup.
      const fix =
        series && f.outbound && (f.taskRow || f.inboundHot)
          ? `fix: ncl tasks delete ${series} --session ${f.session}`
          : f.taskRow === undefined
            ? 'inbound.db not read, see its own line'
            : 'no verb removes this session yet; see nanoclaw-54';
      note(`spent task session; remain: ${[...remain, 'central row'].join(', ')}; ${fix}`, PROTECTS.spent);
    }
  }
  return { status: f.row ? `${f.row.status}${task ? ' task' : ''}` : 'no central row', notes, spent };
}

type Shape = Map<string, string[]>;

/** Tables and their columns, as the file has them. */
export function shapeOf(db: Database.Database): Shape {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all() as string[];
  return new Map(
    tables.map((t) => [t, db.prepare('SELECT name FROM pragma_table_info(?)').pluck().all(t) as string[]]),
  );
}

/** The shape a schema constant produces, read back from an in-memory database. */
export function schemaShape(sql: string): Shape {
  const db = new Database(':memory:');
  db.exec(sql);
  const shape = shapeOf(db);
  db.close();
  return shape;
}

/** One line per table the file lacks and per column missing or extra. */
export function shapeLines(expected: Shape, actual: Shape): string[] {
  const lines: string[] = [];
  for (const [table, columns] of expected) {
    const have = actual.get(table);
    if (!have) {
      lines.push(`missing table ${table}`);
      continue;
    }
    for (const c of columns) if (!have.includes(c)) lines.push(`${table} missing column ${c}`);
    for (const c of have) if (!columns.includes(c)) lines.push(`${table} extra column ${c}`);
  }
  return lines;
}

// A read can land mid-write: a live journal then reads as one needing rollback,
// or a page reads torn. Both clear once the writer commits, as in the runner's readInbound.
const MID_WRITE_ERRORS = new Set<unknown>(['SQLITE_READONLY_ROLLBACK', 'SQLITE_CORRUPT']);
const MID_WRITE_RETRY_MS = 1000;
const MID_WRITE_BACKOFF_MS = 10;

async function readDb<T>(file: string, read: (db: Database.Database) => T): Promise<T> {
  const deadline = Date.now() + MID_WRITE_RETRY_MS;
  for (;;) {
    // better-sqlite3's default `timeout` sets busy_timeout to 5000 ms.
    const db = new Database(file, { readonly: true });
    try {
      return read(db);
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      if (!MID_WRITE_ERRORS.has(code) || Date.now() >= deadline) throw err;
    } finally {
      db.close();
    }
    // Wait without holding the host's thread: delivery polls run meanwhile.
    await new Promise((resolve) => setTimeout(resolve, MID_WRITE_BACKOFF_MS));
  }
}

/** Whether the file's header asks for WAL (byte 19, the read version, is 2): opening it then creates a -wal and a -shm. */
function inWalMode(file: string): boolean {
  const header = Buffer.alloc(20);
  try {
    const fd = fs.openSync(file, 'r');
    try {
      fs.readSync(fd, header, 0, header.length, 0);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // A file that will not open or read (mode 000, a folder in its place) gets its error line from read()'s open.
    return false;
  }
  return header[19] === 2;
}

function countRows(db: Database.Database): Record<string, number> {
  const rows: Record<string, number> = {};
  for (const table of shapeOf(db).keys()) {
    // outbound.db is the agent's to write, table names included.
    const quoted = `"${table.replaceAll('"', '""')}"`;
    rows[table] = db.prepare(`SELECT COUNT(*) FROM ${quoted}`).pluck().get() as number;
  }
  return rows;
}

/** Inbound rows the host counts as due (countDueMessages' terms; a test holds the two in step). */
export const DUE_INBOUND = `status = 'pending' AND kind != 'system' AND trigger = 1
     AND (process_after IS NULL OR datetime(process_after) <= datetime('now'))`;

const OLDEST_DUE_IN = `
  SELECT (julianday('now') - MIN(julianday(COALESCE(process_after, timestamp)))) * 86400
    FROM messages_in
   WHERE ${DUE_INBOUND}`;

// Seconds since the earliest of a JSON array of times, in SQLite's own date terms.
const SINCE_EARLIEST = "SELECT (julianday('now') - MIN(julianday(value))) * 86400 FROM json_each(?)";

const TASK_ROW = "SELECT 1 FROM messages_in WHERE kind = 'task' AND (id = ? OR series_id = ?)";

function seconds(value: unknown): number | null {
  return typeof value === 'number' ? Math.round(value) : null;
}

/** The file and the journal files beside it; undefined when the file is not there (a delete can land mid-scan). */
function statFile(file: string): FileBlock | undefined {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  const sidecars: Record<string, number> = {};
  for (const suffix of ['-journal', '-wal', '-shm']) {
    // One look: a writer's commit can delete its -journal at any moment.
    const side = fs.statSync(file + suffix, { throwIfNoEntry: false });
    if (side) sidecars[suffix] = side.size;
  }
  return { file: path.basename(file), path: file, bytes: stat.size, sidecars };
}

export async function checkSessions(args: Record<string, unknown>): Promise<CheckReport> {
  const root = sessionsRootDir();
  if (!fs.existsSync(root)) throw new Error(`no sessions root at ${root}`);
  const group = args.group as string | undefined;

  let rows: SessionRow[];
  try {
    rows = await getDb().all<SessionRow>(
      `SELECT id, agent_group_id, thread_id, status FROM sessions${group ? ' WHERE agent_group_id = ?' : ''}`,
      ...(group ? [group] : []),
    );
  } catch (err) {
    throw new Error(`central DB unreadable at ${CENTRAL_DB_PATH}: ${(err as Error).message}`, { cause: err });
  }
  const byKey = new Map(rows.map((r) => [`${r.agent_group_id}/${r.id}`, r]));

  // Groups and sessions are directories. Dot entries are not sessions: `.inbound-moved` in the root;
  // `.inbound`, `.context`, `.claude-shared` per group.
  const dirs = (dir: string) =>
    fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => e.name);
  const folders = new Set<string>();
  for (const g of dirs(root).filter((name) => !group || name === group)) {
    for (const s of dirs(path.join(root, g))) folders.add(`${g}/${s}`);
  }

  const expected = { inbound: schemaShape(INBOUND_SCHEMA), outbound: schemaShape(OUTBOUND_SCHEMA) };
  const findings: Finding[] = [];
  const sessions: SessionBlock[] = [];
  let spent = 0;

  for (const key of [...new Set([...byKey.keys(), ...folders])].sort()) {
    const [g, s] = key.split('/');
    const row = byKey.get(key);
    const note = (text: string, protects: string) => findings.push({ session: key, text, protects });
    const block: SessionBlock = { session: key, status: '', files: [] };
    sessions.push(block);

    // Files left with a hot journal after the retry window.
    const hot = new Set<string>();
    const read = async <T>(file: string, fn: (db: Database.Database) => T): Promise<T | undefined> => {
      try {
        return await readDb(file, fn);
      } catch (err) {
        // The readonly-rollback message reads like a permissions fault; name the state instead.
        const hotJournal = (err as { code?: unknown }).code === 'SQLITE_READONLY_ROLLBACK';
        if (hotJournal) hot.add(file);
        const text = hotJournal
          ? 'a hot journal beside it (a write still in progress, or one cut off); the next read-write open rolls it back'
          : (err as Error).message;
        note(`${path.basename(file)}: error: ${text}`, PROTECTS.unreadable);
        return undefined;
      }
    };
    const inspect = async (file: string, shape: Shape): Promise<FileBlock | undefined> => {
      let fileBlock: FileBlock | undefined;
      try {
        fileBlock = statFile(file);
      } catch (err) {
        // A path that will not stat (a symlink loop, a folder shut to the host) gets one line, not the run's end.
        note(`${path.basename(file)}: error: ${(err as Error).message}`, PROTECTS.unreadable);
        return undefined;
      }
      if (!fileBlock) return undefined;
      block.files.push(fileBlock);
      if ('-wal' in fileBlock.sidecars) {
        // A read-only open beside a non-empty -wal creates a -shm.
        note(`${fileBlock.file}: a -wal file beside it; not read, since opening it can create a -shm`, PROTECTS.wal);
        return fileBlock;
      }
      if (inWalMode(file)) {
        note(`${fileBlock.file}: in WAL mode; not read, since opening it can create a -wal`, PROTECTS.wal);
        return fileBlock;
      }
      const facts = await read(file, (db) => ({ shape: shapeOf(db), rows: countRows(db) }));
      if (facts) {
        fileBlock.rows = facts.rows;
        for (const line of shapeLines(shape, facts.shape)) note(`${fileBlock.file}: ${line}`, PROTECTS.shape);
      }
      return fileBlock;
    };
    const age = (fileBlock: FileBlock, waited: number | null) => {
      fileBlock.oldest_undelivered_s = waited;
      if (waited !== null && waited >= AGED_AFTER_S) {
        note(`${fileBlock.file}: oldest undelivered row has waited ${formatAge(waited)}`, PROTECTS.growth);
      }
    };

    const series = seriesOf(row?.thread_id ?? null);
    const inbound = inboundDbPath(g, s);
    const outbound = outboundDbPath(g, s);
    let delivered: Set<string> | undefined;
    let taskRow: boolean | undefined = false;
    const inboundFile = await inspect(inbound, expected.inbound);
    if (inboundFile) {
      // A file that would not open has its error line already.
      const facts =
        inboundFile.rows &&
        (await read(inbound, (db) => ({
          waited: seconds(db.prepare(OLDEST_DUE_IN).pluck().get()),
          delivered: getDeliveredIds(db),
          taskRow: Boolean(db.prepare(TASK_ROW).get(series, series)),
        })));
      taskRow = facts ? facts.taskRow : undefined;
      if (facts) {
        age(inboundFile, facts.waited);
        delivered = facts.delivered;
      }
    }
    const outboundFile = await inspect(outbound, expected.outbound);
    // Without inbound.db's delivered rows, every outbound row would read as undelivered.
    if (outboundFile?.rows && delivered) {
      const waited = await read(outbound, (db) => {
        const waiting = getDueOutboundMessages(db).filter((m) => !delivered.has(m.id));
        return db
          .prepare(SINCE_EARLIEST)
          .pluck()
          .get(JSON.stringify(waiting.map((m) => m.deliver_after ?? m.timestamp)));
      });
      if (waited !== undefined) age(outboundFile, seconds(waited));
    }

    const verdict = classifySession({
      session: s,
      row,
      folder: folders.has(key),
      inboundDir: fs.existsSync(inboundMailboxDir({ agentGroupId: g, sessionId: s })),
      context: fs.existsSync(sessionContextPath(g, s)),
      outbound: fs.existsSync(outbound),
      legacyInbound: fs.existsSync(legacyInboundDbPath({ agentGroupId: g, sessionId: s })),
      taskRow,
      inboundHot: hot.has(inbound),
    });
    block.status = verdict.status;
    for (const n of verdict.notes) note(n.text, n.protects);
    if (verdict.spent) spent += 1;
  }

  return { root, sessions, findings, spent_task_sessions: spent, anomalies: findings.length };
}

function formatAge(s: number): string {
  if (s < 7200) return `${Math.round(s / 60)}m`;
  if (s < 172800) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

function formatFile(f: FileBlock): string {
  const sidecars = Object.entries(f.sidecars).map(([suffix, bytes]) => `, ${suffix} ${bytes} B`);
  const rows = f.rows
    ? Object.entries(f.rows)
        .map(([table, n]) => `${table} ${n}`)
        .join(', ')
    : 'rows unread';
  const waited =
    f.oldest_undelivered_s === undefined
      ? ''
      : `; oldest undelivered ${f.oldest_undelivered_s === null ? 'none' : formatAge(f.oldest_undelivered_s)}`;
  return `  ${f.file} ${f.bytes} B${sidecars.join('')}; ${rows}${waited}`;
}

// outbound.db's table and column names are the agent's to choose: control characters print escaped,
// so a name cannot start a line of its own in the report.
function printable(line: string): string {
  return line.replace(/\p{Cc}/gu, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
}

export function formatCheck(data: unknown): string {
  const report = data as CheckReport;
  return [
    `sessions root: ${report.root}`,
    ...report.sessions.flatMap((s) => [`${s.session} (${s.status})`, ...s.files.map(formatFile)]),
    `findings: ${report.anomalies}`,
    ...report.findings.map((f) => `  ${f.session} ${f.text} [${f.protects}]`),
    `spent task sessions: ${report.spent_task_sessions}`,
  ]
    .map(printable)
    .join('\n');
}
