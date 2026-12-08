/**
 * Read-only task runs. A task created with `--scope read-only` runs in its own
 * task session; the host refuses everything that session writes outward
 * except what is listed here. Two choke points apply it: the top of
 * `deliverMessage` (every outbound row) and the `ncl` guard (every command from
 * a container). The container's tool list is not changed, so it holds for
 * every provider. It does not stop shell commands, local file writes, or
 * requests through the credential gateway.
 */
import { isContainerRunning } from './container-runner.js';
import { getSession, TASKS_SYSTEM_THREAD_ID } from './db/sessions.js';
import { appendRunLog } from './modules/scheduling/run-log.js';
import { parseTaskContent } from './modules/scheduling/task-content.js';
import { withExistingMailboxSession, writeSessionMessage } from './session-manager.js';
import type { Session } from './types.js';

/**
 * Everything a read-only run may do; anything not named here is refused,
 * including row kinds, actions and commands added later. Outbound rows: its
 * final text to its own run log (`task_log`) and an `ncl` request (`system`
 * row, action `cli_request`), which the guard then judges against `commands`:
 * the open list, get and history reads, and `tasks-append-log` on the run's
 * own series.
 */
export const READ_ONLY_ALLOWED = {
  rowKinds: new Set(['task_log']),
  systemActions: new Set(['cli_request']),
  commands: new Set([
    'approvals-get',
    'approvals-list',
    'destinations-list',
    'dropped-messages-list',
    'groups-config-get',
    'groups-get',
    'groups-list',
    'members-list',
    'messaging-groups-get',
    'messaging-groups-list',
    'policies-list',
    'roles-list',
    'sessions-get',
    'sessions-history',
    'sessions-list',
    'tasks-append-log',
    'tasks-get',
    'tasks-list',
    'templates-list',
    'user-dms-list',
    'users-get',
    'users-list',
    'wirings-get',
    'wirings-list',
  ]),
};

/**
 * A read-only run: its series, and its occurrence: the task row that came due
 * last, which stays the same while the next one is armed during the run.
 */
export interface ReadOnlyRun {
  series: string;
  occurrence: string;
}

/** Thrown at the top of deliverMessage for a row a read-only run may not send; the row is marked failed once. */
export class ReadOnlyRefusal extends Error {
  constructor(
    readonly run: ReadOnlyRun,
    readonly attempt: string,
  ) {
    super(refusalText(attempt));
    this.name = 'ReadOnlyRefusal';
  }
}

export function refusalText(attempt: string): string {
  return `Refused: ${attempt}; this task run is read-only (scope: read-only).`;
}

/** What an outbound row is, named by the tool that writes it, and where it was going. Null when the row is allowed. */
export function refusedRow(row: {
  kind: string;
  channelType: string | null;
  platformId: string | null;
  content: Record<string, unknown>;
}): string | null {
  const { kind, content } = row;
  if (READ_ONLY_ALLOWED.rowKinds.has(kind)) return null;
  if (kind === 'system') {
    const action = String(content.action);
    if (READ_ONLY_ALLOWED.systemActions.has(action)) return null;
    return typeof content.name === 'string' ? `${action} "${content.name}"` : action;
  }
  // A card or question goes to the session's own route, which a task session does not have.
  if (!row.channelType) return `${rowTool(content)} with no target`;
  const target = row.channelType === 'agent' ? `agent ${row.platformId}` : `${row.channelType}/${row.platformId}`;
  return `${rowTool(content)} to ${target}`;
}

function rowTool(content: Record<string, unknown>): string {
  if (content.type === 'ask_question') return 'ask_user_question';
  if (content.type === 'card') return 'send_card';
  if (content.operation === 'reaction') return 'add_reaction';
  if (content.operation === 'edit') return 'edit_message';
  if (Array.isArray(content.files) && content.files.length > 0) return 'send_file';
  return 'send_message';
}

/** The refused part of an `ncl` command in a read-only run of `series`, or null when it may run. */
export function refusedCommand(command: string, args: Record<string, unknown>, series: string): string | null {
  if (!READ_ONLY_ALLOWED.commands.has(command)) return `ncl ${command}`;
  if (command === 'tasks-append-log' && args.id && args.id !== series) return `ncl ${command} --id ${args.id}`;
  return null;
}

/** The read-only run this session is, or null for any other session. */
export async function readOnlyRun(session: Session): Promise<ReadOnlyRun | null> {
  // Only a per-series task thread; the legacy shared task thread has no series.
  if (!session.thread_id?.startsWith(`${TASKS_SYSTEM_THREAD_ID}:`)) return null;
  const series = session.thread_id.slice(TASKS_SYSTEM_THREAD_ID.length + 1);
  const run = await withExistingMailboxSession(session.agent_group_id, session.id, (mailbox) => {
    const task = mailbox.getTask(series);
    if (!task || parseTaskContent(task.content).scope !== 'read-only') return null;
    return { series, occurrence: mailbox.getLastDueTask(series)!.id };
  });
  return run ?? null;
}

export async function readOnlySeriesOfSession(sessionId: string): Promise<string | null> {
  const session = await getSession(sessionId);
  return session ? ((await readOnlyRun(session))?.series ?? null) : null;
}

/** One host-stamped run-log line per refusal. */
export async function logRefusal(agentGroupId: string, series: string, attempt: string): Promise<void> {
  await appendRunLog(agentGroupId, series, refusalText(attempt));
}

/** The occurrence each session was last told about. */
const noticed = new Map<string, string>();

/**
 * A refused send already told its tool "sent", so the host tells the run: a
 * triggering row the runner answers in a turn of its own after the run's turn.
 * Once per occurrence, so a send refused in that turn opens no other, and only
 * while the container runs, so a notice never starts one. That is why this is
 * not `notifyAgent`, which wakes the session. The text covers the run's later
 * refusals, which reach only the run log.
 */
export async function noticeRefusal(session: Session, refusal: ReadOnlyRefusal): Promise<void> {
  if (!isContainerRunning(session.id) || noticed.get(session.id) === refusal.run.occurrence) return;
  const text = `${refusal.message} Nothing was sent, and every other send in this run is refused too. Do not retry: this run may only read (ncl list, get and history commands) and write its run log.`;
  await writeSessionMessage(session.agent_group_id, session.id, {
    id: `sys-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    kind: 'chat',
    timestamp: new Date().toISOString(),
    platformId: session.agent_group_id,
    channelType: 'agent',
    threadId: null,
    content: JSON.stringify({ text, sender: 'system', senderId: 'system' }),
  });
  noticed.set(session.id, refusal.run.occurrence);
}
