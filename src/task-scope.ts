/**
 * Read-only task runs. A task created with `--scope read-only` runs in its own
 * task session; the host refuses everything that session writes outward
 * except what is listed here. Two choke points apply it: the top of
 * `deliverMessage` (every outbound row) and the `ncl` guard (every command from
 * a container). The container's tool list is not changed, so it holds for
 * every provider. It does not stop shell commands, local file writes, or
 * requests through the credential gateway.
 */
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

/** Thrown at the top of deliverMessage for a row a read-only run may not send; the row is marked failed once. */
export class ReadOnlyRefusal extends Error {
  constructor(
    readonly series: string,
    readonly attempt: string,
  ) {
    super(refusalText(attempt));
    this.name = 'ReadOnlyRefusal';
  }
}

function refusalText(attempt: string): string {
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

/** The series whose read-only run this session is, or null for any other session. */
export async function readOnlySeries(session: Session): Promise<string | null> {
  // Only a per-series task thread; the legacy shared task thread has no series.
  if (!session.thread_id?.startsWith(`${TASKS_SYSTEM_THREAD_ID}:`)) return null;
  const series = session.thread_id.slice(TASKS_SYSTEM_THREAD_ID.length + 1);
  const task = await withExistingMailboxSession(session.agent_group_id, session.id, (mailbox) =>
    mailbox.getTask(series),
  );
  return task && parseTaskContent(task.content).scope === 'read-only' ? series : null;
}

export async function readOnlySeriesOfSession(sessionId: string): Promise<string | null> {
  const session = await getSession(sessionId);
  return session ? readOnlySeries(session) : null;
}

/** One host-stamped run-log line per refusal; the reason the caller hands back to the agent. */
export async function logRefusal(agentGroupId: string, series: string, attempt: string): Promise<string> {
  const text = refusalText(attempt);
  await appendRunLog(agentGroupId, series, text);
  return text;
}

/**
 * A refused send already told its tool "sent", so the host tells the session
 * in the same run: a triggering row the runner pushes into the live turn.
 */
export async function noticeRefusal(session: Session, refusal: ReadOnlyRefusal): Promise<void> {
  const text = `${await logRefusal(session.agent_group_id, refusal.series, refusal.attempt)} Nothing was sent. Do not retry: this run may only read (ncl list, get and history commands) and write its run log.`;
  await writeSessionMessage(session.agent_group_id, session.id, {
    id: `sys-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    kind: 'chat',
    timestamp: new Date().toISOString(),
    platformId: session.agent_group_id,
    channelType: 'agent',
    threadId: null,
    content: JSON.stringify({ text, sender: 'system', senderId: 'system' }),
  });
}
