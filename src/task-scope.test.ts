/**
 * Read-only task runs (src/task-scope.ts): the host refuses what a read-only
 * run sends at the top of deliverMessage and at the ncl guard. The agent group
 * here runs the codex provider and has no container config or tool denylist:
 * the refusals come from the host alone.
 */
import Database from 'better-sqlite3';
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./config.js', async () => {
  const actual = await vi.importActual<typeof import('./config.js')>('./config.js');
  return {
    ...actual,
    DATA_DIR: `${process.env.TEST_TMP}/nanoclaw-test-task-scope`,
    GROUPS_DIR: `${process.env.TEST_TMP}/nanoclaw-test-task-scope/groups`,
    TIMEZONE: 'UTC',
  };
});

vi.mock('./container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
  buildAgentGroupImage: vi.fn().mockResolvedValue(undefined),
}));

const requestApproval = vi.hoisted(() => vi.fn());
vi.mock('./modules/approvals/index.js', async () => ({
  ...(await vi.importActual<object>('./modules/approvals/index.js')),
  requestApproval,
}));

const TEST_DIR = `${process.env.TEST_TMP}/nanoclaw-test-task-scope`;
const RUN_LOG = (series: string) => `${TEST_DIR}/groups/test-agent/tasks/${series}.md`;

import { isContainerRunning } from './container-runner.js';
import { initTestDb, closeDb, runMigrations, createAgentGroup, createMessagingGroup } from './db/index.js';
import {
  createPendingApproval,
  createSession,
  getPendingApproval,
  getSession,
  getSessionsByAgentGroup,
  TASKS_SYSTEM_THREAD_ID,
} from './db/sessions.js';
import { deliverSessionMessages, registerDeliveryAction, setDeliveryAdapter } from './delivery.js';
import { unguarded } from './guard/index.js';
import { getAgentMailbox } from './mailbox/index.js';
import { inboundDbPath, outboundDbPath } from './mailbox/sqlite/paths.js';
import { createDestination } from './modules/agent-to-agent/db/agent-destinations.js';
import { handleRecurrence } from './modules/scheduling/recurrence.js';
import { parseTaskContent } from './modules/scheduling/task-content.js';
import { initSessionFolder, resolveSession, withMailboxSession } from './session-manager.js';
import { dispatch } from './cli/dispatch.js';
import type { CallerContext } from './cli/frame.js';
import { listCommands } from './cli/registry.js';
import { READ_ONLY_ALLOWED } from './task-scope.js';
import type { Session } from './types.js';
import './cli/commands/index.js';
import './cli/delivery-action.js'; // the cli_request bridge

const HOST: CallerContext = { caller: 'host' };

function now(): string {
  return new Date().toISOString();
}

function agentCtx(sessionId: string): CallerContext {
  return { caller: 'agent', agentGroupId: 'ag-1', sessionId, messagingGroupId: '' };
}

async function createTask(args: Record<string, unknown>): Promise<{ series: string; session: Session }> {
  const resp = await dispatch({ id: 'c', command: 'tasks-create', args: { group: 'ag-1', ...args } }, HOST);
  if (!resp.ok) throw new Error(resp.error.message);
  const { series_id, session_id } = resp.data as { series_id: string; session_id: string };
  return { series: series_id, session: (await getSession(session_id))! };
}

async function scopeOf(series: string): Promise<unknown> {
  const resp = await dispatch({ id: 'g', command: 'tasks-get', args: { group: 'ag-1', id: series } }, HOST);
  if (!resp.ok) throw new Error(resp.error.message);
  return (resp.data as { scope: unknown }).scope;
}

function writeOut(session: Session, id: string, kind: string, content: object, to?: [string, string]): void {
  const db = new Database(outboundDbPath('ag-1', session.id));
  db.prepare(
    `INSERT INTO messages_out (id, timestamp, kind, channel_type, platform_id, content)
     VALUES (?, datetime('now'), ?, ?, ?, ?)`,
  ).run(id, kind, to?.[0] ?? null, to?.[1] ?? null, JSON.stringify(content));
  db.close();
}

function deliveryStatus(session: Session): Record<string, string> {
  const db = new Database(inboundDbPath('ag-1', session.id), { readonly: true });
  const rows = db.prepare('SELECT message_out_id, status FROM delivered').all() as Array<{
    message_out_id: string;
    status: string;
  }>;
  db.close();
  return Object.fromEntries(rows.map((r) => [r.message_out_id, r.status]));
}

function notices(session: Session): string[] {
  const db = new Database(inboundDbPath('ag-1', session.id), { readonly: true });
  const rows = db.prepare("SELECT content FROM messages_in WHERE kind = 'chat' AND trigger = 1").all() as Array<{
    content: string;
  }>;
  db.close();
  return rows.map((r) => JSON.parse(r.content).text as string);
}

function cliResponseOk(session: Session, requestId: string): unknown {
  const db = new Database(inboundDbPath('ag-1', session.id), { readonly: true });
  const row = db.prepare('SELECT content FROM messages_in WHERE id = ?').get(`cli-resp-${requestId}`) as
    { content: string } | undefined;
  db.close();
  return row && JSON.parse(row.content).frame.ok;
}

function runLog(series: string): string[] {
  return fs.existsSync(RUN_LOG(series)) ? fs.readFileSync(RUN_LOG(series), 'utf8').trim().split('\n') : [];
}

/** The series' live row: the one running, or the next one armed. */
async function taskRow(session: Session, series: string): Promise<string> {
  return (await withMailboxSession('ag-1', session.id, (mailbox) => mailbox.getTask(series)))!.id;
}

/** Makes a task row come due `minutesAgo` minutes ago, as its run would. */
function cameDue(session: Session, rowId: string, minutesAgo: number): void {
  const db = new Database(inboundDbPath('ag-1', session.id));
  db.prepare('UPDATE messages_in SET process_after = ? WHERE id = ?').run(
    new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    rowId,
  );
  db.close();
}

/** Makes the next call of one mailbox method throw, as a locked inbound database would. */
function failOnce(method: string): { mockRestore(): void } {
  const store = getAgentMailbox();
  const open = store.session.bind(store);
  let failNext = true;
  return vi.spyOn(store, 'session').mockImplementation(((key: never, action: (m: object) => unknown) =>
    open(key, (mailbox) =>
      action(
        new Proxy(mailbox, {
          get: (target, prop) =>
            prop === method && failNext
              ? () => {
                  failNext = false;
                  throw new Error('database is locked');
                }
              : Reflect.get(target, prop),
        }),
      ),
    )) as never);
}

/** Ends the series' current occurrence and arms the next, as the host does after a run. */
async function nextOccurrence(session: Session, series: string): Promise<void> {
  const current = await withMailboxSession('ag-1', session.id, (mailbox) => mailbox.getTask(series));
  const db = new Database(inboundDbPath('ag-1', session.id));
  db.prepare("UPDATE messages_in SET status = 'completed' WHERE id = ?").run(current!.id);
  db.close();
  await withMailboxSession('ag-1', session.id, (mailbox) => handleRecurrence(mailbox, session));
  const next = await withMailboxSession('ag-1', session.id, (mailbox) => mailbox.getTask(series));
  expect(next!.id).not.toBe(current!.id);
  expect(parseTaskContent(next!.content).scope).toBe('read-only');
}

const TELEGRAM: [string, string] = ['telegram', 'telegram:123'];
const sent: string[] = [];

beforeEach(async () => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  await runMigrations(await initTestDb());
  await createAgentGroup({
    id: 'ag-1',
    name: 'Seat',
    folder: 'test-agent',
    agent_provider: 'codex',
    created_at: now(),
  });
  await createAgentGroup({ id: 'ag-2', name: 'Other', folder: 'other-agent', agent_provider: null, created_at: now() });
  await createMessagingGroup({
    id: 'mg-1',
    channel_type: 'telegram',
    platform_id: 'telegram:123',
    name: 'Chat',
    is_group: 0,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  await createDestination({
    agent_group_id: 'ag-1',
    local_name: 'chat',
    target_type: 'channel',
    target_id: 'mg-1',
    created_at: now(),
  });
  sent.length = 0;
  vi.mocked(isContainerRunning).mockReturnValue(false);
  requestApproval.mockReset().mockResolvedValue({ sent: true });
  setDeliveryAdapter({
    async deliver(_channelType, _platformId, _threadId, _kind, content) {
      sent.push(content);
      return 'pm';
    },
  });
});

afterEach(async () => {
  await closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('the --scope flag', () => {
  it('create sets it, a task without it is full, and update sets and clears it', async () => {
    const readOnly = await createTask({ prompt: 'sweep', process_after: '2999-01-01T00:00:00Z', scope: 'read-only' });
    const plain = await createTask({ prompt: 'brief', process_after: '2999-01-01T00:00:00Z' });
    expect(await scopeOf(readOnly.series)).toBe('read-only');
    expect(await scopeOf(plain.series)).toBe('full');

    for (const scope of ['read-only', 'full']) {
      const resp = await dispatch(
        { id: 'u', command: 'tasks-update', args: { group: 'ag-1', id: plain.series, scope } },
        HOST,
      );
      expect(resp.ok).toBe(true);
      expect(await scopeOf(plain.series)).toBe(scope);
    }
  });

  it('is refused for a task on the legacy shared task thread', async () => {
    await createSession({
      id: 'legacy',
      agent_group_id: 'ag-1',
      messaging_group_id: null,
      thread_id: TASKS_SYSTEM_THREAD_ID,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: now(),
    });
    initSessionFolder('ag-1', 'legacy');
    await withMailboxSession('ag-1', 'legacy', (db) =>
      db.insertTask({
        id: 'old-task',
        seriesId: 'old-task',
        processAfter: '2999-01-01T00:00:00.000Z',
        recurrence: null,
        content: JSON.stringify({ prompt: 'old' }),
      }),
    );

    const resp = await dispatch(
      { id: 'u', command: 'tasks-update', args: { group: 'ag-1', id: 'old-task', scope: 'read-only' } },
      HOST,
    );
    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.message).toContain('legacy shared task thread');
    expect(await scopeOf('old-task')).toBe('full');
  });
});

describe('a read-only run, at delivery', () => {
  it('refuses every send once, logs each, and keeps its run-log text', async () => {
    const { series, session } = await createTask({
      prompt: 'sweep',
      process_after: '2999-01-01T00:00:00Z',
      scope: 'read-only',
    });
    const unguardedAction = vi.fn();
    registerDeliveryAction('test_unguarded', unguardedAction, unguarded('test action'));

    writeOut(session, 'o-chat', 'chat', { text: 'hi' }, TELEGRAM);
    writeOut(session, 'o-agent', 'chat', { text: 'hi' }, ['agent', 'ag-2']);
    writeOut(session, 'o-file', 'chat', { text: '', files: ['a.txt'] }, TELEGRAM);
    writeOut(session, 'o-react', 'chat', { operation: 'reaction', messageId: 'm1', emoji: 'heart' }, TELEGRAM);
    writeOut(session, 'o-edit', 'chat', { operation: 'edit', messageId: 'm1', text: 'changed' }, TELEGRAM);
    // A card and a question go to the session's own route, which a task session does not have.
    writeOut(session, 'o-card', 'chat-sdk', { type: 'card', card: { title: 't' } });
    writeOut(session, 'o-ask', 'chat-sdk', { type: 'ask_question', questionId: 'q', title: 't', options: ['a'] });
    writeOut(session, 'o-create', 'system', { action: 'create_agent', name: 'Helper' });
    writeOut(session, 'o-install', 'system', { action: 'install_packages', apt: ['jq'], npm: [] });
    writeOut(session, 'o-mcp', 'system', { action: 'add_mcp_server', name: 'srv', command: 'x' });
    writeOut(session, 'o-unguarded', 'system', { action: 'test_unguarded' });
    writeOut(session, 'o-ncl', 'system', { action: 'cli_request', requestId: 'r1', command: 'tasks-list', args: {} });
    writeOut(session, 'o-ncl-no', 'system', {
      action: 'cli_request',
      requestId: 'r2',
      command: 'tasks-create',
      args: { prompt: 'x', process_after: '2999-01-01T00:00:00Z' },
    });
    writeOut(session, 'o-log', 'task_log', { text: 'checked; nothing new' });

    await deliverSessionMessages(session);
    await deliverSessionMessages(session); // a refused row is not retried

    expect(sent).toEqual([]);
    expect(unguardedAction).not.toHaveBeenCalled();
    expect(await getSessionsByAgentGroup('ag-2')).toEqual([]); // no agent-to-agent delivery
    const refusedIds = [
      'o-chat',
      'o-agent',
      'o-file',
      'o-react',
      'o-edit',
      'o-card',
      'o-ask',
      'o-create',
      'o-install',
      'o-mcp',
      'o-unguarded',
    ];
    expect(deliveryStatus(session)).toEqual({
      ...Object.fromEntries(refusedIds.map((id) => [id, 'failed'])),
      'o-ncl': 'delivered',
      'o-ncl-no': 'delivered',
      'o-log': 'delivered',
    });
    expect(cliResponseOk(session, 'r1')).toBe(true); // the ncl request reached dispatch and was answered
    expect(cliResponseOk(session, 'r2')).toBe(false);

    const refusals = [
      'send_message to telegram/telegram:123',
      'send_message to agent ag-2',
      'send_file to telegram/telegram:123',
      'add_reaction to telegram/telegram:123',
      'edit_message to telegram/telegram:123',
      'send_card with no target',
      'ask_user_question with no target',
      'create_agent "Helper"',
      'install_packages',
      'add_mcp_server "srv"',
      'test_unguarded',
      'ncl tasks-create',
    ].map((what) => `Refused: ${what}; this task run is read-only (scope: read-only).`);
    expect(runLog(series).map((line) => line.replace(/^\S+ \S+ — /, ''))).toEqual([
      ...refusals,
      'checked; nothing new',
    ]);
    expect(notices(session)).toEqual([]); // no container runs: no one to tell, nothing to wake
  });

  it('tells a running run once per occurrence, so the turn the notice opens cannot open another', async () => {
    const { series, session } = await createTask({ prompt: 'sweep', recurrence: '0 7 * * *', scope: 'read-only' });
    cameDue(session, await taskRow(session, series), 2);
    vi.mocked(isContainerRunning).mockReturnValue(true);
    writeOut(session, 'o-1', 'chat', { text: 'one' }, TELEGRAM);
    writeOut(session, 'o-2', 'chat', { text: 'two' }, ['agent', 'ag-2']);
    await deliverSessionMessages(session);
    await nextOccurrence(session, series); // the sweep arms run 2 before the turn the notice opens
    writeOut(session, 'o-3', 'chat', { text: 'sent again after the notice' }, TELEGRAM);
    await deliverSessionMessages(session);

    expect(notices(session)).toEqual([
      'Refused: send_message to telegram/telegram:123; this task run is read-only (scope: read-only). ' +
        'Nothing was sent, and every other send in this run is refused too. ' +
        'Do not retry: this run may only read (ncl list, get and history commands) and write its run log.',
    ]);
    expect(runLog(series)).toHaveLength(3);

    cameDue(session, await taskRow(session, series), 1);
    writeOut(session, 'run2-chat', 'chat', { text: 'hi' }, TELEGRAM);
    await deliverSessionMessages(session);
    expect(notices(session)).toHaveLength(2);
  });

  it('tells an on-demand run and the scheduled run after it, each once', async () => {
    const { series, session } = await createTask({ prompt: 'sweep', recurrence: '0 7 * * *', scope: 'read-only' });
    const scheduled = await taskRow(session, series);
    const run = await dispatch({ id: 'r', command: 'tasks-run', args: { group: 'ag-1', id: series } }, HOST);
    if (!run.ok) throw new Error(run.error.message);
    cameDue(session, (run.data as { row_id: string }).row_id, 2);
    vi.mocked(isContainerRunning).mockReturnValue(true);
    writeOut(session, 'o-1', 'chat', { text: 'on demand' }, TELEGRAM);
    await deliverSessionMessages(session);

    cameDue(session, scheduled, 1);
    writeOut(session, 'o-2', 'chat', { text: 'scheduled' }, TELEGRAM);
    await deliverSessionMessages(session);
    expect(notices(session)).toHaveLength(2);
  });

  it('tells the run at its next refusal when writing the notice failed', async () => {
    const { session } = await createTask({
      prompt: 'sweep',
      process_after: '2999-01-01T00:00:00Z',
      scope: 'read-only',
    });
    vi.mocked(isContainerRunning).mockReturnValue(true);
    const spy = failOnce('insertMessage');
    writeOut(session, 'o-1', 'chat', { text: 'one' }, TELEGRAM);
    await deliverSessionMessages(session);
    writeOut(session, 'o-2', 'chat', { text: 'two' }, ['agent', 'ag-2']);
    await deliverSessionMessages(session);
    spy.mockRestore();

    const told = notices(session);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatch(/^Refused: send_message to agent ag-2;/);
  });

  it('logs and tells a refusal once when recording it failed the first time', async () => {
    const { series, session } = await createTask({
      prompt: 'sweep',
      process_after: '2999-01-01T00:00:00Z',
      scope: 'read-only',
    });
    vi.mocked(isContainerRunning).mockReturnValue(true);
    const spy = failOnce('markDeliveryFailed');
    writeOut(session, 'o-1', 'chat', { text: 'one' }, TELEGRAM);

    await deliverSessionMessages(session);
    await deliverSessionMessages(session);
    spy.mockRestore();

    expect(deliveryStatus(session)).toEqual({ 'o-1': 'failed' });
    expect(runLog(series)).toHaveLength(1);
    expect(notices(session)).toHaveLength(1);
  });

  it('still refuses on run 2 of a recurring read-only task', async () => {
    const { series, session } = await createTask({ prompt: 'sweep', recurrence: '0 7 * * *', scope: 'read-only' });
    await nextOccurrence(session, series);

    writeOut(session, 'run2-chat', 'chat', { text: 'hi' }, TELEGRAM);
    await deliverSessionMessages(session);

    expect(sent).toEqual([]);
    expect(deliveryStatus(session)['run2-chat']).toBe('failed');
  });

  it('marks the row failed, tells the run, and refuses ncl with its reason when the refusal cannot be logged', async () => {
    const { session } = await createTask({
      prompt: 'sweep',
      process_after: '2999-01-01T00:00:00Z',
      scope: 'read-only',
    });
    vi.mocked(isContainerRunning).mockReturnValue(true);
    fs.mkdirSync(`${TEST_DIR}/groups/test-agent`, { recursive: true });
    fs.writeFileSync(`${TEST_DIR}/groups/test-agent/tasks`, 'not a folder'); // appendRunLog throws
    writeOut(session, 'o-1', 'chat', { text: 'one' }, TELEGRAM);
    writeOut(session, 'o-2', 'chat', { text: 'two' }, TELEGRAM);

    await deliverSessionMessages(session);

    expect(deliveryStatus(session)).toEqual({ 'o-1': 'failed', 'o-2': 'failed' });
    expect(notices(session)).toHaveLength(1);
    const resp = await dispatch(
      { id: 'c', command: 'tasks-create', args: { prompt: 'x', process_after: '2999-01-01T00:00:00Z' } },
      agentCtx(session.id),
    );
    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.message).toContain('this task run is read-only (scope: read-only)');
  });
});

describe('a read-only run, at the ncl guard', () => {
  it('runs list, get and its own append-log, and refuses the rest with a logged reason and no card', async () => {
    const { series, session } = await createTask({
      prompt: 'sweep',
      process_after: '2999-01-01T00:00:00Z',
      scope: 'read-only',
    });
    const other = await createTask({ prompt: 'brief', process_after: '2999-01-01T00:00:00Z' });
    const ctx = agentCtx(session.id);

    for (const [command, args] of [
      ['tasks-list', {}],
      ['tasks-get', { id: series }],
      ['tasks-append-log', { msg: 'noted' }],
    ] as const) {
      const resp = await dispatch({ id: command, command, args }, ctx);
      expect(resp.ok, command).toBe(true);
    }

    for (const [command, args] of [
      ['tasks-create', { prompt: 'x', process_after: '2999-01-01T00:00:00Z' }],
      ['destinations-add', { name: 'x', type: 'channel', target: 'mg-1' }],
      ['tasks-append-log', { msg: 'stray', id: other.series }],
    ] as const) {
      const resp = await dispatch({ id: command, command, args }, ctx);
      expect(resp.ok, command).toBe(false);
      if (!resp.ok) expect(resp.error.message).toContain('this task run is read-only (scope: read-only)');
    }

    expect(requestApproval).not.toHaveBeenCalled();
    expect(runLog(other.series)).toEqual([]);
    expect(runLog(series).map((line) => line.replace(/^\S+ \S+ — /, ''))).toEqual([
      'noted',
      'Refused: ncl tasks-create; this task run is read-only (scope: read-only).',
      'Refused: ncl destinations-add; this task run is read-only (scope: read-only).',
      `Refused: ncl tasks-append-log --id ${other.series}; this task run is read-only (scope: read-only).`,
    ]);
  });

  it('allows exactly the open list, get and history commands and tasks append-log', () => {
    const reads = listCommands()
      .filter((cmd) => cmd.access === 'open' && /-(list|get|history)$/.test(cmd.name))
      .map((cmd) => cmd.name);
    expect([...READ_ONLY_ALLOWED.commands].sort()).toEqual([...reads, 'tasks-append-log'].sort());
  });
});

describe('the same seat outside the read-only run', () => {
  it('sends and runs ncl normally from its chat session and from a full task, during that run', async () => {
    const readOnly = await createTask({ prompt: 'sweep', process_after: '2999-01-01T00:00:00Z', scope: 'read-only' });
    writeOut(readOnly.session, 'ro', 'chat', { text: 'no' }, TELEGRAM);
    const full = await createTask({ prompt: 'brief', process_after: '2999-01-01T00:00:00Z' });
    const { session: chat } = await resolveSession('ag-1', 'mg-1', null, 'shared');

    writeOut(chat, 'chat-out', 'chat', { text: 'from chat' }, TELEGRAM);
    writeOut(full.session, 'full-out', 'chat', { text: 'from full task' }, TELEGRAM);
    await deliverSessionMessages(readOnly.session);
    await deliverSessionMessages(chat);
    await deliverSessionMessages(full.session);

    expect(sent.map((content) => JSON.parse(content).text)).toEqual(['from chat', 'from full task']);
    const create = await dispatch(
      { id: 'c', command: 'tasks-create', args: { prompt: 'x', process_after: '2999-01-01T00:00:00Z' } },
      agentCtx(chat.id),
    );
    expect(create.ok).toBe(true);
  });

  it('reads no task scope for a threaded chat session', async () => {
    const opens = async (threadId: string | null): Promise<number> => {
      const { session } = await resolveSession('ag-1', 'mg-1', threadId, 'per-thread');
      writeOut(session, `out-${threadId}`, 'chat', { text: 'hi' }, TELEGRAM);
      const spy = vi.spyOn(getAgentMailbox(), 'session');
      await deliverSessionMessages(session);
      const count = spy.mock.calls.length;
      spy.mockRestore();
      return count;
    };
    expect(await opens('a-thread-long-enough-to-slice')).toBe(await opens(null));
  });

  it('holds clearing a read-only scope for approval, and the approved replay clears it', async () => {
    const { series } = await createTask({ prompt: 'sweep', process_after: '2999-01-01T00:00:00Z', scope: 'read-only' });
    const { session: chat } = await resolveSession('ag-1', 'mg-1', null, 'shared');

    const held = await dispatch(
      { id: 'u', command: 'tasks-update', args: { id: series, scope: 'full' } },
      agentCtx(chat.id),
    );
    expect(held.ok).toBe(false);
    if (!held.ok) expect(held.error.code).toBe('approval-pending');
    expect(await scopeOf(series)).toBe('read-only');

    const { payload } = requestApproval.mock.calls[0][0] as {
      payload: { frame: { id: string; command: string; args: Record<string, unknown> }; callerContext: CallerContext };
    };
    await createPendingApproval({
      approval_id: 'appr-1',
      request_id: 'u',
      action: 'cli_command',
      payload: JSON.stringify(payload),
      created_at: now(),
      title: 't',
      options_json: '[]',
    });
    const replay = await dispatch(payload.frame, payload.callerContext, { grant: await getPendingApproval('appr-1') });
    expect(replay.ok).toBe(true);
    expect(await scopeOf(series)).toBe('full');
  });
});
