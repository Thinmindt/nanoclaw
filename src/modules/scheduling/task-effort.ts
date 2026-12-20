/**
 * A scheduled task's own reasoning effort. A task may carry one level from the
 * ladder below; its runs start at that level, held to the seat's ceiling
 * (`container_configs.task_effort_ceiling`, xhigh when unset). A task with no
 * level runs at the seat's configured effort, as every run did before.
 */
import { getContainerConfig } from '../../db/container-configs.js';
import { TASKS_SYSTEM_THREAD_ID } from '../../db/sessions.js';
import { withExistingMailboxSession } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { isTaskEffort, parseTaskContent, TASK_EFFORTS, type TaskEffort } from './task-content.js';

/** The seat's ceiling from its stored value, which `ncl groups config update` checked; unset means xhigh. */
export function seatCeiling(stored: string | null | undefined): TaskEffort {
  return (stored as TaskEffort | null | undefined) ?? 'xhigh';
}

/** One ladder level, for a task's effort or a seat's ceiling; anything else, `max` included, is refused. */
export function parseEffortLevel(value: string, flag: string): TaskEffort {
  if (isTaskEffort(value)) return value;
  throw new Error(`${flag} must be one of ${TASK_EFFORTS.join(', ')} (got "${value}")`);
}

/** A task's effort as set by `ncl tasks create|update --effort`: on the ladder and within the seat's ceiling. */
export function parseTaskEffort(value: string, ceiling: TaskEffort): TaskEffort {
  const effort = parseEffortLevel(value, '--effort');
  if (above(effort, ceiling)) {
    throw new Error(`--effort ${effort} is above this seat's task effort ceiling, ${ceiling}`);
  }
  return effort;
}

/** The effort a task run starts at: the task's own, held to the ceiling, which may have dropped since it was set. */
export function runEffort(asked: TaskEffort, ceiling: TaskEffort): TaskEffort {
  return above(asked, ceiling) ? ceiling : asked;
}

/** The run-log line that records the effort a run started at. */
export function runEffortLine(asked: TaskEffort, ceiling: TaskEffort): string {
  const effort = runEffort(asked, ceiling);
  return effort === asked
    ? `Container started at effort ${effort}, the task's own.`
    : `Container started at effort ${effort}: the task asks ${asked}, above this seat's ceiling.`;
}

function above(a: TaskEffort, b: TaskEffort): boolean {
  return TASK_EFFORTS.indexOf(a) > TASK_EFFORTS.indexOf(b);
}

/** The effort a task run starts at, and the line its run log gets once the container has started. */
export interface TaskRunEffort {
  series: string;
  effort: TaskEffort;
  line: string;
}

/**
 * The effort a task session's container starts at. Undefined for any other
 * session, for a task with no effort of its own (it runs at the seat's
 * configured effort), and for a session whose series a restamp removed.
 */
export async function taskRunEffort(session: Session): Promise<TaskRunEffort | undefined> {
  if (!session.thread_id?.startsWith(`${TASKS_SYSTEM_THREAD_ID}:`)) return undefined;
  const series = session.thread_id.slice(TASKS_SYSTEM_THREAD_ID.length + 1);
  const task = await withExistingMailboxSession(session.agent_group_id, session.id, (mailbox) =>
    mailbox.getTask(series),
  );
  // A restamp that drops a template task deletes its rows and leaves the session.
  const asked = task ? parseTaskContent(task.content).effort : null;
  if (!asked) return undefined;
  const ceiling = seatCeiling((await getContainerConfig(session.agent_group_id))?.task_effort_ceiling);
  return { series, effort: runEffort(asked, ceiling), line: runEffortLine(asked, ceiling) };
}
