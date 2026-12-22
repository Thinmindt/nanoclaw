/**
 * Per-session reconcile — one session's maintenance pass, extracted from the
 * host sweep so it can run per key instead of only inside the global tick.
 * `reconcileSession(sessionId)` is the `ReconcileFn` shape from
 * src/reconcile.ts: level-triggered, reads current state, a missing or
 * closed session is a clean no-op.
 *
 * Stuck / idle detection (replaces the old IDLE_TIMEOUT setTimeout + 10-min
 * heartbeat threshold):
 *
 *   If the container isn't running and there are 'processing' rows left over
 *   (e.g. it crashed mid-turn) → reset them to pending with backoff +
 *   tries++. Existing retry machinery does the rest.
 *
 *   If the container IS running:
 *     1. Absolute ceiling: heartbeat age > max(30 min, current_bash_timeout)
 *        → kill. Covers the "alive but silent for 30 min" case. Extended
 *        only while Bash is declared as running longer, honouring the
 *        user's own timeout directive. Kill then resets processing rows.
 *        When no heartbeat file exists yet, falls back to the tracked
 *        container spawn time so a container that goes idle without ever
 *        reaching an SDK event —
 *        and so never writes a heartbeat — still ages out instead of
 *        living forever (see decideStuckAction's grace-period comment).
 *
 *     2. Message-scoped stuck: for each 'processing' row, tolerance =
 *        max(60s, current_bash_timeout_ms_if_Bash_running). If
 *        (claim_age > tolerance) AND (heartbeat_mtime <= status_changed)
 *        → kill + reset this message + tries++. Semantics: "container
 *        claimed a message and went quiet past tolerance since the claim."
 */
import fs from 'fs';

import { getSessionClaim } from './db/coordination.js';
import { getSession, isTaskThread, updateSession } from './db/sessions.js';
import { getAgentGroup } from './db/agent-groups.js';
import { ABSOLUTE_CEILING_MS_RAW, CLAIM_STUCK_MS_RAW } from './config.js';
import { log } from './log.js';
import { heartbeatPath, withExistingMailboxSession } from './session-manager.js';
import { getContainerStartedAtMs, isContainerRunning, killContainer } from './container-runner.js';
import { requestWake } from './request-wake.js';
import { isFailureNotice, routeClause, tellGiveUp } from './delivery.js';
import { tellSenders } from './sender-notice.js';
import type { Session } from './types.js';
import type { ContainerState, InboundMailbox, MessageRetry, OutboundMailbox } from './mailbox/index.js';

const DAY_MS = 24 * 60 * 60 * 1000;

// One global env override per timer, read once at host start like every other
// NANOCLAW_* setting. Anything that is not a whole number of ms inside
// [min, 24 h] is refused with a warning and the built-in default is used.
function envOverrideMs(name: string, raw: string, defaultMs: number, minMs: number): number {
  if (raw === '') return defaultMs;
  const parsed = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (Number.isNaN(parsed) || parsed < minMs || parsed > DAY_MS) {
    log.warn(`Ignoring ${name}=${raw}: expected an integer between ${minMs} and ${DAY_MS} ms; using ${defaultMs}`);
    return defaultMs;
  }
  return parsed;
}

// Absolute idle ceiling for a running container. If the heartbeat file hasn't
// been touched in this long, the container is either stuck or doing genuinely
// nothing — kill and restart on the next inbound. Override with
// NANOCLAW_ABSOLUTE_CEILING_MS (60 s .. 24 h).
export const ABSOLUTE_CEILING_MS = envOverrideMs(
  'NANOCLAW_ABSOLUTE_CEILING_MS',
  ABSOLUTE_CEILING_MS_RAW,
  30 * 60 * 1000,
  60 * 1000,
);
// Stuck tolerance window applied per 'processing' claim — "did we see any
// signs of life since this message was claimed?" Override with
// NANOCLAW_CLAIM_STUCK_MS (10 s .. 24 h).
export const CLAIM_STUCK_MS = envOverrideMs('NANOCLAW_CLAIM_STUCK_MS', CLAIM_STUCK_MS_RAW, 60 * 1000, 10 * 1000);
const MAX_TRIES = 5;
const BACKOFF_BASE_MS = 5000;

export type StuckDecision =
  | { action: 'ok' }
  | { action: 'kill-ceiling'; heartbeatAgeMs: number; ceilingMs: number }
  | { action: 'kill-claim'; messageId: string; claimAgeMs: number; toleranceMs: number };

/**
 * Pure decision for whether a running container should be killed this sweep
 * tick. Inputs are all deterministic; filesystem and mailbox reads happen in the
 * caller.
 */
export function decideStuckAction(args: {
  now: number;
  heartbeatMtimeMs: number; // 0 when heartbeat file absent
  containerStartedAtMs?: number; // fallback when heartbeat file absent
  containerState: ContainerState | null;
  claims: Array<{ messageId: string; statusChanged: string }>;
}): StuckDecision {
  const { now, heartbeatMtimeMs, containerStartedAtMs, containerState, claims } = args;
  const declaredBashMs = bashTimeoutMs(containerState);

  // Ceiling check prefers the heartbeat file's mtime. A freshly-spawned
  // container hasn't had any SDK activity yet so no heartbeat file exists —
  // if we treated that as infinitely stale we'd kill every container within
  // seconds of spawn. But "no heartbeat file" isn't only a spawn-grace-period
  // signal: a container can also finish its one turn (or find nothing to do)
  // without its poll loop ever reaching an SDK event, in which case a
  // heartbeat file is never created for the rest of that container's life,
  // and it sits alive-but-idle forever, immune to this check. Falling back
  // to the container's spawn timestamp gives fresh spawns the same grace
  // period as before (age starts at ~0) while still aging out a
  // container that never ticks. Genuinely-dead containers that never wrote a
  // heartbeat AND have no session record are caught by the separate
  // "container process not running" cleanup path, not here. If a fresh
  // container is hanging at the gate (claimed a message but never did
  // anything) the claim-stuck check below handles it independently of this
  // fallback.
  const effectiveHeartbeatMs = heartbeatMtimeMs !== 0 ? heartbeatMtimeMs : (containerStartedAtMs ?? 0);
  if (effectiveHeartbeatMs !== 0) {
    const heartbeatAge = now - effectiveHeartbeatMs;
    const ceiling = Math.max(ABSOLUTE_CEILING_MS, declaredBashMs ?? 0);
    if (heartbeatAge > ceiling) {
      return { action: 'kill-ceiling', heartbeatAgeMs: heartbeatAge, ceilingMs: ceiling };
    }
  }

  const tolerance = Math.max(CLAIM_STUCK_MS, declaredBashMs ?? 0);
  for (const claim of claims) {
    const claimedAt = Date.parse(claim.statusChanged);
    if (Number.isNaN(claimedAt)) continue;
    const claimAge = now - claimedAt;
    if (claimAge <= tolerance) continue;
    if (heartbeatMtimeMs > claimedAt) continue;
    return { action: 'kill-claim', messageId: claim.messageId, claimAgeMs: claimAge, toleranceMs: tolerance };
  }

  return { action: 'ok' };
}

/** A per-task session with no live tasks and no running container is spent → close it. */
export function shouldCloseTaskSession(
  threadId: string | null,
  containerRunning: boolean,
  liveTaskCount: number,
): boolean {
  return isTaskThread(threadId) && !containerRunning && liveTaskCount === 0;
}

/** Reconcile one session against current state. Missing/closed sessions no-op. */
export async function reconcileSession(sessionId: string): Promise<void> {
  const session = await getSession(sessionId);
  if (!session || session.status !== 'active') return;
  await reconcileActiveSession(session);
}

async function reconcileActiveSession(session: Session): Promise<void> {
  const agentGroup = await getAgentGroup(session.agent_group_id);
  if (!agentGroup) return;

  const givenUp: MessageRetry[] = [];
  try {
    let dueCount = 0;
    let shouldWake = false;
    const exists = await withExistingMailboxSession(agentGroup.id, session.id, async (mailbox) => {
      mailbox.applyProcessingAcks(mailbox.getTerminalProcessingAcks());
      dueCount = mailbox.countDueMessages();
      shouldWake = dueCount > 0 && !isContainerRunning(session.id);
      if (!shouldWake) {
        await maintainSessionMailbox(mailbox, session, agentGroup.id, givenUp);
      }
      return true;
    });
    if (!exists) return;

    if (shouldWake) {
      // Waking refreshes routing through the mailbox. Keep it outside the
      // session transaction so serialized implementations do not re-enter
      // themselves while the sweep still owns the session.
      log.info('Waking container for due messages', { sessionId: session.id, count: dueCount });
      await requestWake(session, 'due-message');

      await withExistingMailboxSession(agentGroup.id, session.id, (mailbox) =>
        maintainSessionMailbox(mailbox, session, agentGroup.id, givenUp),
      );
    }
  } catch (err) {
    log.error('Session mailbox sweep failed', {
      agentGroupId: agentGroup.id,
      sessionId: session.id,
      err,
    });
  } finally {
    // Outside the mailbox hold: a send to a channel or another session's mailbox never holds this one. After a throw
    // too: a message marked failed is never read again, so its sender is told now or never. Not awaited: the sweep
    // arms its next tick only when every reconcile has ended, so a hung send here would stop it.
    void tellSenders(session, agentGroup.name, givenUp);
  }
}

/** Adds each message it gives up on whose sender is owed a line to `givenUp` as it is marked failed. */
async function maintainSessionMailbox(
  mailbox: InboundMailbox & OutboundMailbox,
  session: Session,
  agentGroupId: string,
  givenUp: MessageRetry[],
): Promise<void> {
  if (isContainerRunning(session.id)) {
    await enforceRunningContainerSla(mailbox, mailbox, session, agentGroupId, givenUp);
  } else {
    await resetStuckProcessingRows(mailbox, mailbox, session, 'container not running', givenUp);
  }

  // MODULE-HOOK:scheduling-recurrence:start
  const { handleRecurrence } = await import('./modules/scheduling/recurrence.js');
  await handleRecurrence(mailbox, session);
  // MODULE-HOOK:scheduling-recurrence:end

  if (isTaskThread(session.thread_id)) {
    const liveTasks = mailbox.countLiveTasks();
    if (shouldCloseTaskSession(session.thread_id, isContainerRunning(session.id), liveTasks)) {
      await updateSession(session.id, { status: 'closed' });
      log.info('Closed spent task session', { sessionId: session.id, threadId: session.thread_id });
    }
  }

  // MODULE-HOOK:cross-session-echo-prune:start
  try {
    const { pruneEchoBacklog } = await import('./modules/cross-session-context/index.js');
    const pruned = pruneEchoBacklog(mailbox);
    if (pruned > 0) log.info('Pruned session-echo backlog', { sessionId: session.id, pruned });
  } catch (err) {
    log.error('Echo backlog prune failed', { sessionId: session.id, err });
  }
  // MODULE-HOOK:cross-session-echo-prune:end
}

function heartbeatMtimeMs(agentGroupId: string, sessionId: string): number {
  const hbPath = heartbeatPath(agentGroupId, sessionId);
  try {
    return fs.statSync(hbPath).mtimeMs;
  } catch {
    return 0;
  }
}

function bashTimeoutMs(state: ContainerState | null): number | null {
  if (!state || state.currentTool !== 'Bash') return null;
  return state.toolDeclaredTimeoutMs;
}

/**
 * The incarnation gate: evidence that predates the current incarnation's
 * durable claim time is not evidence against this container. A heartbeat
 * mtime older than the claim is the previous incarnation's file — treated as
 * absent, so the spawn-time fallback gives the fresh container its grace. A
 * processing claim older than the claim time was inherited from a crashed
 * predecessor — its age is measured from this incarnation's start, so the
 * fresh container gets a full tolerance window to clear it before it can
 * kill. Replaces the old wake-tick grace flag: the fence is a durable fact
 * about when this incarnation began, not volatile "we just woke it"
 * bookkeeping — it survives restarts and applies on every pass, not only the
 * one that issued the wake.
 */
async function enforceRunningContainerSla(
  inDb: InboundMailbox,
  outDb: OutboundMailbox,
  session: Session,
  agentGroupId: string,
  givenUp: MessageRetry[],
): Promise<void> {
  let incarnationStartMs = 0;
  const claimRow = await getSessionClaim(session.id);
  if (claimRow?.claimed_at) {
    const parsed = Date.parse(claimRow.claimed_at);
    if (!Number.isNaN(parsed)) incarnationStartMs = parsed;
  }

  const rawHeartbeatMs = heartbeatMtimeMs(agentGroupId, session.id);
  const gatedHeartbeatMs = rawHeartbeatMs >= incarnationStartMs ? rawHeartbeatMs : 0;
  const gatedClaims = outDb.getProcessingClaims().map((claim) => {
    const claimedAt = Date.parse(claim.statusChanged);
    if (Number.isNaN(claimedAt) || claimedAt >= incarnationStartMs) return claim;
    return { ...claim, statusChanged: new Date(incarnationStartMs).toISOString() };
  });

  const decision = decideStuckAction({
    now: Date.now(),
    heartbeatMtimeMs: gatedHeartbeatMs,
    containerStartedAtMs: getContainerStartedAtMs(session.id),
    containerState: outDb.getContainerState(),
    claims: gatedClaims,
  });

  if (decision.action === 'ok') return;

  if (decision.action === 'kill-ceiling') {
    // Most ceiling kills reap an idle container; warn only when one cuts off a claimed message.
    const fields = { sessionId: session.id, heartbeatAgeMs: decision.heartbeatAgeMs, ceilingMs: decision.ceilingMs };
    if (gatedClaims.length === 0) {
      log.info('Stopping idle container past absolute ceiling', fields);
    } else {
      log.warn('Killing container past absolute ceiling', { ...fields, claimsInFlight: gatedClaims.length });
    }
    killContainer(session.id, 'absolute-ceiling');
    return resetStuckProcessingRows(inDb, outDb, session, 'absolute-ceiling', givenUp);
  }

  log.warn('Killing container — message claimed then silent', {
    sessionId: session.id,
    messageId: decision.messageId,
    claimAgeMs: decision.claimAgeMs,
    toleranceMs: decision.toleranceMs,
  });
  killContainer(session.id, 'claim-stuck');
  return resetStuckProcessingRows(inDb, outDb, session, 'claim-stuck', givenUp);
}

export function _resetStuckProcessingRowsForTesting(
  inDb: InboundMailbox,
  outDb: OutboundMailbox,
  session: Session,
  reason: string,
): Promise<void> {
  return resetStuckProcessingRows(inDb, outDb, session, reason, []);
}

/**
 * Adds each message it gives up on whose sender is owed a line to `givenUp` as soon as it is marked failed, so a
 * throw on a later claim leaves the caller holding it: a failed message is never read again.
 */
async function resetStuckProcessingRows(
  inDb: InboundMailbox,
  outDb: OutboundMailbox,
  session: Session,
  reason: string,
  givenUp: MessageRetry[],
): Promise<void> {
  const claims = outDb.getProcessingClaims();
  const now = Date.now();
  for (const { messageId } of claims) {
    const msg = inDb.getMessageForRetry(messageId, 'pending');
    if (!msg) continue;

    // Already rescheduled for a future retry — don't bump tries again. The
    // wake path (sweep step 2) will fire when process_after elapses and a
    // fresh container will clean the orphan claim on startup.
    if (msg.processAfter && Date.parse(msg.processAfter) > now) continue;

    if (msg.tries >= MAX_TRIES) {
      inDb.markMessageFailed(msg.id);
      log.warn('Message marked as failed after max retries', {
        messageId: msg.id,
        sessionId: session.id,
        reason,
      });
      if (owedGiveUpLine(msg)) {
        await noticeGiveUp(inDb, session, msg, reason);
        givenUp.push(msg);
      }
    } else {
      const backoffMs = BACKOFF_BASE_MS * Math.pow(2, msg.tries);
      const backoffSec = Math.floor(backoffMs / 1000);
      inDb.retryWithBackoff(msg.id, backoffSec);
      log.info('Reset stale message with backoff', {
        messageId: msg.id,
        tries: msg.tries,
        backoffMs,
        reason,
      });
    }
  }

  // Drop the orphan 'processing' rows. Without this, the next sweep tick
  // would re-read them, see the old status_changed timestamp, conclude the
  // freshly respawned container is stuck, and SIGKILL it before its
  // agent-runner has a chance to run clearStaleProcessingAcks() on startup.
  try {
    const cleared = outDb.deleteOrphanProcessingClaims();
    if (cleared > 0) {
      log.info('Cleared orphan processing claims', { sessionId: session.id, cleared, reason });
    }
  } catch (err) {
    log.warn('Failed to clear orphan processing claims', { sessionId: session.id, err });
  }
}

/**
 * Whether a message the sweep gave up on is told about, to its session and to its sender. Only a message that asked
 * for a turn: the trigger-0 rows claimed with it (earlier chat lines, echoes) asked for no answer, so a stuck batch
 * leaves one line. Never a failure notice, whatever its trigger (a peer runner's arrives with trigger 1), so a notice
 * is never answered with a notice. Content that is not JSON is not told about.
 */
export function owedGiveUpLine(msg: Pick<MessageRetry, 'trigger' | 'content'>): boolean {
  if (!msg.trigger) return false;
  try {
    return !isFailureNotice(msg.content);
  } catch {
    return false;
  }
}

/**
 * Never throws. Leaves the session one line about a message the sweep gave up on: a chat message by the id the agent
 * saw it under, a task row as a scheduled task run (the agent sees no id for one). The line goes where delivery's
 * give-up line goes (tellGiveUp).
 */
async function noticeGiveUp(inDb: InboundMailbox, session: Session, msg: MessageRetry, reason: string): Promise<void> {
  try {
    const what = msg.kind === 'task' ? 'a scheduled task run' : `the message id="${msg.seq}"`;
    const text = `Not answered: ${what}${routeClause(' from ', msg)} was given up after ${msg.tries} tries (${reason}).`;
    await tellGiveUp(session, text, (notice) => inDb.insertMessage(notice));
  } catch (err) {
    log.warn('Failed to tell the session a row was given up', { messageId: msg.id, sessionId: session.id, err });
  }
}
