/**
 * Sweep hook for recurring tasks.
 *
 * Every sweep tick, find `messages_in` rows that are `completed` AND still
 * have a `recurrence` cron expression. For each, compute the next run via
 * cron-parser, then arm the next occurrence atomically (insert a fresh
 * pending row copying series_id forward + clear the recurrence on the
 * original, one durable step via `armNextTask`) so a crash between the two
 * writes can never leave the series both armed and re-clonable.
 *
 * Called from `src/reconcile-session.ts` inside `MODULE-HOOK:scheduling-recurrence`.
 * When scheduling ships inline (current state through PR #7), the hook is a
 * direct dynamic import. When scheduling moves to the modules branch in
 * PR #8, the install skill re-fills the marker on install.
 */
import { CronExpressionParser } from 'cron-parser';

import { resolveGroupTimezone } from '../../container-config.js';
import { log } from '../../log.js';
import type { Session } from '../../types.js';
import type { InboundMailbox } from '../../mailbox/index.js';
import { appendRunLog } from './run-log.js';

// Consecutive failed runs (the series' trailing FAILED runs — derived from
// occurrence rows, no stored counter; a run fails on a pre-task script error
// or a failed agent run) throttle a broken series instead of letting it wake
// a container at raw cron cadence forever.
// A deliberate wakeAgent=false gate is a normal completed run and never backs
// off. Mirrors the stuck-message retry in host-sweep.ts (BACKOFF_BASE_MS
// doubling, MAX_TRIES → failed): fail loud, don't spin.
const SCRIPT_FAIL_PAUSE_CAP = 8;
const SCRIPT_BACKOFF_CAP_MIN = 60;

/** 2, 4, 8, 16, 32, 60, 60… minutes for fails = 1, 2, 3… */
export function scriptBackoffMinutes(fails: number): number {
  return Math.min(2 * 2 ** (fails - 1), SCRIPT_BACKOFF_CAP_MIN);
}

/** Host-written line in the series run log: a series auto-paused (no agent
 *  session exists to call append-log), or the effort a task's
 *  container started at. Uses the shared appendRunLog helper (one writer
 *  format). The log sits in the container-writable group folder and
 *  appendRunLog can throw; neither the sweep nor a container start may fail
 *  over a log line, so every failure is logged and swallowed. */
export async function appendHostTaskNote(agentGroupId: string, seriesId: string, note: string): Promise<void> {
  try {
    await appendRunLog(agentGroupId, seriesId, note);
  } catch (err) {
    log.warn('Could not append host task note to run log', { agentGroupId, seriesId, err });
  }
}

export async function handleRecurrence(inDb: InboundMailbox, session: Session): Promise<void> {
  const recurring = inDb.getCompletedRecurring();
  // Resolved per call, not cached at module load: a group timezone change
  // (approved `groups config update --timezone`) must shift the series from
  // the very next re-arm.
  const tz = await resolveGroupTimezone(session.agent_group_id);

  for (const msg of recurring) {
    try {
      // Interpret the cron expression in the user's timezone. v1 did this
      // (src/v1/task-scheduler.ts:20-49); without it, a task written "0 9 * * *"
      // by an agent running in a user's local TZ fires at 09:00 UTC instead of
      // 09:00 user-local.
      const newId = `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      let cronNext: Date;
      try {
        cronNext = CronExpressionParser.parse(msg.recurrence, { tz }).next().toDate();
      } catch (err) {
        // A schedule that cannot produce a next run would fail again on every
        // sweep. Re-arm PAUSED so the series stays listed and
        // `ncl tasks update --recurrence` can repair it in place.
        await inDb.armNextTask(msg.id, {
          id: newId,
          seriesId: msg.seriesId,
          processAfter: new Date().toISOString(),
          recurrence: msg.recurrence,
          content: msg.content,
          status: 'paused',
        });
        const reason = err instanceof Error ? err.message : String(err);
        // Commands first: `ncl tasks get` clips each line to 200 code points,
        // and the reason has no fixed length.
        await appendHostTaskNote(
          session.agent_group_id,
          msg.seriesId,
          `auto-paused: schedule cannot be read; \`ncl tasks update --id ${msg.seriesId} --recurrence "<cron>"\`, then \`ncl tasks resume ${msg.seriesId}\` (${reason})`,
        );
        log.error('Task series auto-paused: schedule cannot be read', {
          seriesId: msg.seriesId,
          recurrence: msg.recurrence,
          sessionId: session.id,
          err,
        });
        continue;
      }

      const scriptFails = inDb.trailingFailedRuns(msg.seriesId);

      if (scriptFails >= SCRIPT_FAIL_PAUSE_CAP) {
        // Re-arm PAUSED at the cron time so `ncl tasks resume` revives the
        // series in place; leave the why in the run log.
        await inDb.armNextTask(msg.id, {
          id: newId,
          seriesId: msg.seriesId,
          processAfter: cronNext.toISOString(),
          recurrence: msg.recurrence,
          content: msg.content,
          status: 'paused',
        });
        // Short enough that `ncl tasks get` (each line clipped to 200 code points)
        // shows it whole for any task id; where each cause shows is in
        // docs/scheduled-tasks.md and the `ncl tasks create` help.
        await appendHostTaskNote(
          session.agent_group_id,
          msg.seriesId,
          `auto-paused after ${scriptFails} consecutive failed runs (script error or failed agent run); \`ncl tasks get ${msg.seriesId}\`, then \`ncl tasks resume ${msg.seriesId}\``,
        );
        log.warn('Task series auto-paused: consecutive failed runs (script error or failed agent run)', {
          seriesId: msg.seriesId,
          scriptFails,
          sessionId: session.id,
        });
        continue;
      }

      const backoffAt = scriptFails > 0 ? Date.now() + scriptBackoffMinutes(scriptFails) * 60_000 : 0;
      const nextRun = new Date(Math.max(cronNext.getTime(), backoffAt)).toISOString();

      await inDb.armNextTask(msg.id, {
        id: newId,
        seriesId: msg.seriesId,
        processAfter: nextRun,
        recurrence: msg.recurrence,
        content: msg.content,
      });

      log.info('Inserted next recurrence', {
        originalId: msg.id,
        newId,
        seriesId: msg.seriesId,
        nextRun,
        ...(scriptFails > 0 && { scriptFails, backoffMin: scriptBackoffMinutes(scriptFails) }),
        sessionId: session.id,
      });
    } catch (err) {
      log.error('Failed to compute next recurrence', {
        messageId: msg.id,
        recurrence: msg.recurrence,
        err,
      });
    }
  }
}
