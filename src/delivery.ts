/**
 * Poll outbound mailboxes and deliver undelivered messages through channel adapters.
 * SQLite reads runner-owned outbound state read-only and records delivery in
 * host-owned inbound state; other implementations preserve that ownership.
 *
 * Two poll loops share one body (`deliverToSessions`): the active poll every
 * ~1s over sessions with a running/idle container, the sweep poll every ~60s
 * over every active session. Each visits up to DELIVERY_CONCURRENCY sessions
 * at once and re-arms at a fixed rate measured from the tick's START, so a
 * slow tick (remote mailbox, many sessions) neither serializes every
 * session's latency nor adds a full interval of dead time after it.
 */
import {
  getRunningSessions,
  getActiveSessions,
  createPendingQuestion,
  getPendingQuestion,
  isTaskThread,
  TASKS_SYSTEM_THREAD_ID,
} from './db/sessions.js';
import { appendRunLog } from './modules/scheduling/run-log.js';
import { logRefusal, noticeRefusal, ReadOnlyRefusal, readOnlyRun, refusedRow } from './task-scope.js';
import { getAgentGroup } from './db/agent-groups.js';
import { getDb, hasTable } from './db/connection.js';
import { getMessagingGroupForSend } from './db/messaging-groups.js';
import { clearDeliveryAttempt, recordDeliveryAttempt } from './db/coordination.js';
import { runGuarded, type DeliveryGuardSpec, type GuardedDeliveryHandler } from './delivery-guard.js';
import { isUnguarded, type Unguarded } from './guard/index.js';
import { mapConcurrent } from './concurrency.js';
import { fanOutboundMessage } from './modules/cross-session-context/index.js';
import { log } from './log.js';
import { normalizeOptions } from './channels/ask-question.js';
import { clearOutbox, readOutboxFiles, withExistingMailboxSession } from './session-manager.js';
import { pauseTypingRefreshAfterDelivery, setTypingAdapter } from './modules/typing/index.js';
import type { OutboundFile } from './channels/adapter.js';
import type { AgentGroup, PendingApproval, Session } from './types.js';
import type { InboundMessage, OutboundMessage } from './mailbox/index.js';

const ACTIVE_POLL_MS = 1000;
const SWEEP_POLL_MS = 60_000;
const MAX_DELIVERY_ATTEMPTS = 3;
/**
 * Sessions drained in parallel per poll tick. A visit is one mailbox round
 * trip (read the queue) plus the channel sends; serially, a tick scaled as
 * sessions × mailbox latency, so ~12 running sessions on a 40 ms/hop remote
 * mailbox already overran the 1 s active interval. Sessions are independent
 * (per-session re-entry is guarded by `inflightDeliveries`; the two polls
 * already interleave across sessions), and message order WITHIN a session is
 * unchanged — drainSession still delivers its rows one by one.
 */
const DELIVERY_CONCURRENCY = 8;

/** How long a drain waits on one send. Past it the row is parked (overdueDeliveries) and the drain returns. */
export const DELIVERY_DEADLINE_MS = 60_000;
/**
 * How long a poll tick waits on one session's drain. A slower drain finishes in the background, still holding
 * inflightDeliveries, so later ticks skip that session; backgroundDrains caps how many.
 */
const TICK_DRAIN_WAIT_MS = 5_000;
/**
 * How long a parked send may stay unsettled before its row is marked failed. One hour, a policy set well past the
 * retry and timeout bounds channel SDKs already have; any send still pending then is given up on.
 */
const OVERDUE_GIVE_UP_MS = 60 * 60_000;
/**
 * Parked sends one session may have at once; past it the session sends nothing new. A given-up send frees its
 * slot while it may still be out, so this bounds new sends per give-up window, not sends outstanding.
 */
const MAX_PARKED_PER_SESSION = 3;

/**
 * Attempt counts live in the `delivery_attempts` table, so they survive a
 * host restart: a poison message gets MAX_DELIVERY_ATTEMPTS total, not
 * MAX_DELIVERY_ATTEMPTS per process lifetime (the old in-memory counter
 * reset on every restart, so a crash-looping host retried it forever).
 * Bookkeeping failures must never break delivery: a failed record skips the
 * give-up decision for this tick (the message just retries next poll), and a
 * failed clear leaves a stale row the next lifecycle of the same id clears.
 */
async function recordAttemptRow(messageId: string, sessionId: string, err: unknown): Promise<number | null> {
  /* eslint-disable no-catch-all/no-catch-all -- attempt bookkeeping must never break delivery */
  try {
    return await recordDeliveryAttempt({
      messageId,
      sessionId,
      now: new Date().toISOString(),
      nextAttemptAt: null,
      error: err instanceof Error ? err.message : String(err),
    });
  } catch (recordErr) {
    log.error('Failed to record delivery attempt — retrying next poll without a count', {
      messageId,
      sessionId,
      err: recordErr,
    });
    return null;
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

async function clearAttemptRow(messageId: string): Promise<void> {
  /* eslint-disable no-catch-all/no-catch-all -- attempt bookkeeping must never break delivery */
  try {
    await clearDeliveryAttempt(messageId);
  } catch (err) {
    log.warn('Failed to clear delivery attempt row', { messageId, err });
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

/**
 * Sessions whose outbound queue is currently being drained.
 *
 * The active poll (1s, running sessions) and the sweep poll (60s, all
 * active sessions) both call deliverSessionMessages, and a running session
 * is in *both* result sets. Without this guard, the two timer chains can
 * race on the same outbound row: both read it as undelivered, both call
 * the channel adapter, both markDelivered (idempotent in the DB via
 * INSERT OR IGNORE — but the user has already seen the message twice).
 *
 * Skipping (vs. queueing) is correct: any message left over when the
 * second caller skips will be picked up on the next poll tick (~1s).
 */
const inflightDeliveries = new Set<string>();

/**
 * Per session, ids of rows whose send passed its deadline and has not settled. Drains skip them, so a send that
 * may still land is not repeated once its row is recorded: a late success marks the row delivered, a late failure
 * counts an attempt and the next tick retries, and at OVERDUE_GIVE_UP_MS the row is given up (it stays failed if
 * the send lands later). A row leaves only after that bookkeeping. Later rows keep going meanwhile, so a parked
 * row can land after them, the same reordering a failed-then-retried row already has.
 */
const overdueDeliveries = new Map<string, Set<string>>();

function unparkDelivery(sessionId: string, messageId: string): void {
  const parked = overdueDeliveries.get(sessionId);
  if (!parked) return;
  parked.delete(messageId);
  if (parked.size === 0) overdueDeliveries.delete(sessionId);
}

/**
 * Drains a tick stopped waiting on (see TICK_DRAIN_WAIT_MS), shared by both
 * polls. Capped at DELIVERY_CONCURRENCY, so drains in flight stay bounded:
 * each poll's DELIVERY_CONCURRENCY plus this many. Past the cap a tick waits
 * on its drains again, so with more hung sessions than the cap a tick slows
 * by about one deadline per DELIVERY_CONCURRENCY of them.
 */
const backgroundDrains = new Set<Promise<void>>();

export function _resetDeliveryStateForTesting(): void {
  deliveryAdapter = null;
  inflightDeliveries.clear();
  overdueDeliveries.clear();
  backgroundDrains.clear();
}

export interface ChannelDeliveryAdapter {
  deliver(
    channelType: string,
    platformId: string,
    threadId: string | null,
    kind: string,
    content: string,
    files?: OutboundFile[],
    /** Delivering adapter instance (defaults to channelType downstream).
     *  Host-internal only — containers never see instance. */
    instance?: string,
    /** Session and outbound row id, unique host-wide and the same on every retry: lets a split reply resume. */
    deliveryId?: string,
  ): Promise<string | undefined>;
  setTyping?(
    channelType: string,
    platformId: string,
    threadId: string | null,
    instance?: string,
    status?: string,
    statusKind?: 'auto' | 'agent',
  ): Promise<void>;
}

let deliveryAdapter: ChannelDeliveryAdapter | null = null;
let activePolling = false;
let sweepPolling = false;

/**
 * Callbacks fired when the delivery adapter is first set (and again if it's
 * replaced). Lets modules that need the adapter at boot (e.g. approvals →
 * gateway approval handlers) hook in without core calling into the module directly.
 *
 * Not a general-purpose registry — narrow lifecycle hook only.
 */
type AdapterReadyCallback = (adapter: ChannelDeliveryAdapter) => void | Promise<void>;
const adapterReadyCallbacks: AdapterReadyCallback[] = [];

/** Current delivery adapter or null if not yet set. Modules use this in live
 *  message-flow handlers where the adapter is guaranteed to be set. For
 *  boot-time setup (before the adapter is ready), use onDeliveryAdapterReady. */
export function getDeliveryAdapter(): ChannelDeliveryAdapter | null {
  return deliveryAdapter;
}

export function onDeliveryAdapterReady(cb: AdapterReadyCallback): void {
  adapterReadyCallbacks.push(cb);
  if (deliveryAdapter) {
    // Already set — fire immediately so late registrations still run.
    void Promise.resolve()
      .then(() => cb(deliveryAdapter as ChannelDeliveryAdapter))
      .catch((err) => log.error('onDeliveryAdapterReady callback threw', { err }));
  }
}

export function setDeliveryAdapter(adapter: ChannelDeliveryAdapter): void {
  deliveryAdapter = adapter;
  // Forward to the typing module so it can fire setTyping on its own
  // interval. Direct call, not a registry — typing is a default module.
  setTypingAdapter(adapter);
  for (const cb of adapterReadyCallbacks) {
    void Promise.resolve()
      .then(() => cb(adapter))
      .catch((err) => log.error('onDeliveryAdapterReady callback threw', { err }));
  }
}

/** Start the active container poll loop (~1s). */
export function startActiveDeliveryPoll(): void {
  if (activePolling) return;
  activePolling = true;
  void pollActive();
}

/** Start the sweep poll loop (~60s). */
export function startSweepDeliveryPoll(): void {
  if (sweepPolling) return;
  sweepPolling = true;
  void pollSweep();
}

async function pollActive(): Promise<void> {
  if (!activePolling) return;
  const startedAt = Date.now();

  try {
    await deliverToSessions(await getRunningSessions());
  } catch (err) {
    log.error('Active delivery poll error', { err });
  }

  if (!activePolling) return;
  setTimeout(() => void pollActive(), nextTickDelay(startedAt, ACTIVE_POLL_MS));
}

async function pollSweep(): Promise<void> {
  if (!sweepPolling) return;
  const startedAt = Date.now();

  try {
    await deliverToSessions(await getActiveSessions());
  } catch (err) {
    log.error('Sweep delivery poll error', { err });
  }

  if (!sweepPolling) return;
  setTimeout(() => void pollSweep(), nextTickDelay(startedAt, SWEEP_POLL_MS));
}

/**
 * Fixed-rate cadence: the next tick starts `intervalMs` after this one
 * STARTED, never before this one ended (ticks don't overlap — the same
 * promise chain arms the next). A tick that overran its interval re-arms
 * after a short breather (a tenth of the interval) rather than spinning.
 */
function nextTickDelay(startedAt: number, intervalMs: number): number {
  return Math.max(Math.floor(intervalMs / 10), intervalMs - (Date.now() - startedAt));
}

/**
 * One poll tick's body: drain every listed session, DELIVERY_CONCURRENCY at a
 * time. A session whose drain throws (central lookup failed, mailbox
 * unavailable) is logged and skipped; it never costs the other sessions
 * their turn this tick.
 */
export async function deliverToSessions(sessions: readonly Session[]): Promise<void> {
  const results = await mapConcurrent(sessions, DELIVERY_CONCURRENCY, (session) => drainWithinTick(session));
  results.forEach((result, i) => {
    if (result.status === 'rejected') {
      log.error('Session delivery failed', { sessionId: sessions[i].id, err: result.reason });
    }
  });
}

/** Drain a session, but hand it to the background past TICK_DRAIN_WAIT_MS. */
async function drainWithinTick(session: Session): Promise<void> {
  const drain = deliverSessionMessages(session);
  if ((await settlesWithin(drain, TICK_DRAIN_WAIT_MS)) || backgroundDrains.size >= DELIVERY_CONCURRENCY) return drain;
  backgroundDrains.add(drain);
  void drain
    .catch((err) => log.error('Session delivery failed', { sessionId: session.id, err }))
    .finally(() => backgroundDrains.delete(drain));
}

export async function deliverSessionMessages(session: Session): Promise<void> {
  // Reject re-entry from a concurrent poll on the same session — see the
  // comment on inflightDeliveries above.
  if (inflightDeliveries.has(session.id)) return;
  inflightDeliveries.add(session.id);

  try {
    await drainSession(session);
  } finally {
    inflightDeliveries.delete(session.id);
  }
}

async function drainSession(session: Session): Promise<void> {
  const agentGroup = await getAgentGroup(session.agent_group_id);
  if (!agentGroup) return;

  // Snapshot parked rows BEFORE reading the queue: a parked row is recorded
  // before it leaves overdueDeliveries, so a row whose send may still land
  // reads as parked or recorded, never as neither.
  const parked = new Set(overdueDeliveries.get(session.id));
  if (parked.size >= MAX_PARKED_PER_SESSION) return;

  // Read the queue in one short mailbox session, then deliver with NO
  // session held open: delivery handlers (agent-to-agent routing, approval
  // notifications, cli_request → dispatch) open their own sessions on this
  // same key, and implementations may serialize session() per key — holding
  // the session across delivery would deadlock them. Same re-entry class the
  // reconciler avoids around requestWake (see reconcile-session.ts).
  let delivered: Set<string>;
  let pending: OutboundMessage[];
  try {
    const existing = await withExistingMailboxSession(agentGroup.id, session.id, (mailbox) => {
      const delivered = mailbox.getDeliveredIds();
      return {
        delivered,
        pending: mailbox
          .getDueMessages(delivered)
          .filter((candidate) => !delivered.has(candidate.id) && !parked.has(candidate.id)),
      };
    });
    if (!existing) return;
    ({ delivered, pending } = existing);
  } catch (err) {
    log.error('Session mailbox delivery failed', {
      agentGroupId: agentGroup.id,
      sessionId: session.id,
      err,
    });
    return;
  }

  for (const hook of batchPreviewHooks) {
    try {
      await hook(
        pending.map(({ kind, content }) => ({ kind, content })),
        session,
      );
    } catch (err) {
      log.warn('Delivery batch-preview hook failed', { sessionId: session.id, err });
    }
  }

  for (const msg of pending) {
    const firstDelivery = delivered.size === 0;
    const send = deliverMessage(msg, session);
    if (!(await settlesWithin(send, DELIVERY_DEADLINE_MS))) {
      parkOverdueDelivery(msg, session, agentGroup, send, firstDelivery);
      // Later rows wait for the next tick, so a stuck channel costs this
      // session one deadline per tick at most.
      return;
    }
    try {
      await completeDelivery(msg, session, agentGroup, await send, firstDelivery);
      delivered.add(msg.id);
    } catch (err) {
      await failDelivery(msg, session, agentGroup, err);
    }
  }
}

/** True when `promise` settles, either way, within `ms`. Never rejects; a later rejection goes unreported here. */
export async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true,
      ),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Throws only if marking fails. */
async function completeDelivery(
  msg: OutboundMessage,
  session: Session,
  agentGroup: AgentGroup,
  platformMsgId: string | undefined,
  firstDelivery: boolean,
): Promise<void> {
  await withExistingMailboxSession(agentGroup.id, session.id, (mailbox) =>
    mailbox.markDelivered(msg.id, platformMsgId ?? null),
  );
  await clearAttemptRow(msg.id);
  if (msg.kind !== 'system' && msg.channelType !== 'agent') {
    pauseTypingRefreshAfterDelivery(session.id);
    if (msg.kind !== 'task_log') {
      // Cross-session context: echo the delivered reply into the
      // conversation's recently active sibling sessions. Unawaited — the
      // next part of a multi-part reply must not wait on ambient writes.
      void fanOutboundMessage(
        {
          id: msg.id,
          kind: msg.kind,
          platform_id: msg.platformId,
          channel_type: msg.channelType,
          content: msg.content,
        },
        session,
        agentGroup,
      );
      for (const hook of postDeliveryHooks) {
        try {
          await hook(msg, session, { firstDelivery });
        } catch (err) {
          log.warn('Post-delivery hook failed', { messageId: msg.id, sessionId: session.id, err });
        }
      }
    }
  }
}

/** Never throws. */
async function failDelivery(
  msg: OutboundMessage,
  session: Session,
  agentGroup: AgentGroup,
  err: unknown,
): Promise<void> {
  if (err instanceof ReadOnlyRefusal) {
    // Refused once, never retried. The log line and the notice follow a
    // recorded mark only: an unrecorded row comes back next tick.
    if (!(await markFailed(msg, session, agentGroup))) return;
    /* eslint-disable no-catch-all/no-catch-all -- refusal bookkeeping must never break delivery */
    try {
      await logRefusal(agentGroup.id, err.run.series, err.attempt);
    } catch (logErr) {
      log.warn('Failed to log a read-only refusal', { messageId: msg.id, sessionId: session.id, err: logErr });
    }
    try {
      await noticeRefusal(session, err);
    } catch (noticeErr) {
      log.warn('Failed to tell the run of a read-only refusal', {
        messageId: msg.id,
        sessionId: session.id,
        err: noticeErr,
      });
    }
    /* eslint-enable no-catch-all/no-catch-all */
    return;
  }
  const notDelivered = (attempts: number) => (what: string) =>
    `Not delivered: ${what} was given up (attempts: ${attempts}, last error: ${String(err)}).`;
  if (err instanceof Undeliverable) {
    log.error('Message cannot be delivered, giving up', { messageId: msg.id, sessionId: session.id, err });
    await giveUp(msg, session, agentGroup, notDelivered(1));
    return;
  }
  const attempts = await recordAttemptRow(msg.id, session.id, err);
  if (attempts !== null && attempts >= MAX_DELIVERY_ATTEMPTS) {
    log.error('Message delivery failed permanently, giving up', {
      messageId: msg.id,
      sessionId: session.id,
      attempts,
      err,
    });
    await giveUp(msg, session, agentGroup, notDelivered(attempts));
  } else {
    log.warn('Message delivery failed, will retry', {
      messageId: msg.id,
      sessionId: session.id,
      // null: the bookkeeping write itself failed; count unknown this tick.
      attempt: attempts,
      maxAttempts: MAX_DELIVERY_ATTEMPTS,
      err,
    });
  }
}

/**
 * The series a per-series task session (`system:tasks:<series>`) runs, or null for any other session, the legacy
 * shared task thread included. Its runs report through the series run log.
 */
export function taskSeries(session: Session): string | null {
  const prefix = `${TASKS_SYSTEM_THREAD_ID}:`;
  if (session.messaging_group_id !== null || !session.thread_id?.startsWith(prefix)) return null;
  return session.thread_id.slice(prefix.length);
}

/** `<preposition><channel>/<address>`, or nothing for a row with no route. */
export function routeClause(
  preposition: string,
  row: { channelType: string | null; platformId: string | null },
): string {
  return row.channelType && row.platformId ? `${preposition}${row.channelType}/${row.platformId}` : '';
}

/**
 * Leaves a session the line about a message the host gave up on: in its series run log for a per-series task session
 * (an inbound chat row would make its next run a chat turn), only in the host log for the legacy shared task thread
 * (no run log, and the same chat-turn problem), else as a failure notice through `insert`.
 */
export async function tellGiveUp(
  session: Session,
  text: string,
  insert: (notice: InboundMessage) => Promise<unknown>,
): Promise<void> {
  const series = taskSeries(session);
  if (series !== null) await appendRunLog(session.agent_group_id, series, text);
  else if (isTaskThread(session.thread_id))
    log.warn('Give-up in the shared task thread, logged only', { sessionId: session.id, text });
  else await insert(failureNotice(session.agent_group_id, text));
}

/** What an outbound row was, for its sender: the start of its text in whole characters, its host action, or its operation (a reaction). */
function describeOutbound(msg: OutboundMessage): string {
  const content = JSON.parse(msg.content);
  if (msg.kind === 'system') return `a host action (${content.action})`;
  if (typeof content.text === 'string' && content.text)
    return `your message "${Array.from(content.text).slice(0, 60).join('')}"`;
  return `your ${content.operation ?? 'message'}`;
}

/** A row no retry can send: it is given up at once. */
export class Undeliverable extends Error {}

/**
 * The id `ask_user_question` gives its card and the card's row. A tap is looked up by this id among the approvals too,
 * so it must never look like one of theirs: `appr-…`, `ga-…`, `nsa-…`, or a chat's own id (`mg-…` or a UUID).
 */
export const QUESTION_ID = /^msg-\d+-[a-z0-9]*$/;

/**
 * Never throws. Marks the row failed, then leaves the sending session one line, which `line` writes around what the
 * row was. Only a recorded mark is told. An unrecorded row comes back next tick. A deleted session has no mailbox to
 * record it in and is told nothing, so neither it nor its run log is re-created. The line is no inbound activity
 * (last_active stays).
 */
async function giveUp(
  msg: OutboundMessage,
  session: Session,
  agentGroup: AgentGroup,
  line: (what: string) => string,
): Promise<void> {
  if (!(await markFailed(msg, session, agentGroup))) return;
  try {
    const text = line(`${describeOutbound(msg)}${routeClause(' to ', msg)}`);
    await tellGiveUp(session, text, (notice) =>
      withExistingMailboxSession(agentGroup.id, session.id, (mailbox) => mailbox.insertMessage(notice)),
    );
  } catch (noticeErr) {
    log.warn('Failed to tell the session a row was given up', {
      messageId: msg.id,
      sessionId: session.id,
      err: noticeErr,
    });
  }
}

/**
 * A system line for a session about a message the host gave up on. It never wakes the session (trigger false), so
 * the agent reads it on its next real turn. It carries the runner's failureNotice flag
 * (container/agent-runner/src/formatter.ts): the runner never takes a reply route from it. The sweep writes no line
 * about a killed row that carries the flag, nor about a trigger-0 row, so a notice can never cause another.
 */
export function failureNotice(agentGroupId: string, text: string): InboundMessage {
  return {
    id: `sys-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    kind: 'chat',
    timestamp: new Date().toISOString(),
    platformId: agentGroupId,
    channelType: 'agent',
    threadId: null,
    content: JSON.stringify({ text, sender: 'system', senderId: 'system', failureNotice: true }),
    processAfter: null,
    recurrence: null,
    trigger: false,
  };
}

/** True when a message's content carries the failureNotice flag that failureNotice() writes. Throws on content that is not JSON. */
export function isFailureNotice(content: string): boolean {
  return JSON.parse(content).failureNotice === true;
}

/** Never throws. True when the row was recorded as failed: false too when the session's mailbox is gone. */
async function markFailed(msg: OutboundMessage, session: Session, agentGroup: AgentGroup): Promise<boolean> {
  try {
    const recorded = await withExistingMailboxSession(agentGroup.id, session.id, (mailbox) => {
      mailbox.markDeliveryFailed(msg.id);
      return true;
    });
    await clearAttemptRow(msg.id);
    return recorded === true;
  } catch (markErr) {
    log.error('Failed to record permanent delivery failure', {
      messageId: msg.id,
      sessionId: session.id,
      err: markErr,
    });
    return false;
  }
}

/** Park a send past its deadline; overdueDeliveries says what happens to the row next. */
function parkOverdueDelivery(
  msg: OutboundMessage,
  session: Session,
  agentGroup: AgentGroup,
  send: Promise<string | undefined>,
  firstDelivery: boolean,
): void {
  overdueDeliveries.set(session.id, (overdueDeliveries.get(session.id) ?? new Set<string>()).add(msg.id));
  const context = {
    messageId: msg.id,
    sessionId: session.id,
    channelType: msg.channelType,
    deadlineMs: DELIVERY_DEADLINE_MS,
  };
  // A system row is a host action (an agent's image rebuild runs for
  // minutes), so a long one is expected, not a stuck channel.
  if (msg.kind === 'system')
    log.info('System action still running past the delivery deadline, parked until it settles', context);
  else log.warn('Message delivery passed its deadline, parked until the send settles', context);

  let gaveUp = false;
  const giveUpTimer = setTimeout(() => {
    gaveUp = true;
    log.error('Parked delivery never settled, marking it failed', {
      messageId: msg.id,
      sessionId: session.id,
      giveUpMs: OVERDUE_GIVE_UP_MS,
    });
    // Ahead of what the row was: `ncl tasks get` clips a run-log line at 200 characters.
    const mayStill = msg.kind === 'system' ? 'finish' : 'arrive, so sending it again could deliver it twice';
    void giveUp(
      msg,
      session,
      agentGroup,
      (what) =>
        `Given up after ${OVERDUE_GIVE_UP_MS / 60_000} minutes with no result, but it may still ${mayStill}: ${what}.`,
    ).finally(() => unparkDelivery(session.id, msg.id));
  }, OVERDUE_GIVE_UP_MS);
  giveUpTimer.unref();

  // After the give-up the row is recorded and unparked there, so a settle changes nothing.
  void send
    .finally(() => clearTimeout(giveUpTimer))
    .then(async (platformMsgId) => {
      if (gaveUp) {
        log.warn('Parked send landed after the give-up, the row stays marked failed', {
          messageId: msg.id,
          sessionId: session.id,
          platformMsgId,
        });
        return;
      }
      await completeDelivery(msg, session, agentGroup, platformMsgId, firstDelivery);
      log.info('Overdue message delivery landed', { messageId: msg.id, sessionId: session.id });
    })
    .catch(async (err) => {
      if (!gaveUp) await failDelivery(msg, session, agentGroup, err);
    })
    .finally(() => {
      if (!gaveUp) unparkDelivery(session.id, msg.id);
    });
}

async function deliverMessage(
  msg: {
    id: string;
    kind: string;
    platformId: string | null;
    channelType: string | null;
    threadId: string | null;
    content: string;
    inReplyTo: string | null;
  },
  session: Session,
): Promise<string | undefined> {
  if (!deliveryAdapter) throw new Undeliverable('no delivery adapter configured');

  const content = JSON.parse(msg.content);

  // A read-only task run sends only what src/task-scope.ts allows. Checked
  // before any branch, so no row kind, channel or action can route around it.
  const readOnly = await readOnlyRun(session);
  if (readOnly) {
    const refused = refusedRow({ ...msg, content });
    if (refused) throw new ReadOnlyRefusal(readOnly, refused);
  }

  // System actions — handle internally (cli_request, etc.)
  if (msg.kind === 'system') {
    await handleSystemAction(content, session);
    return;
  }

  // Task-run log: the runner mirrors a run's final text here (one-door
  // delivery — final text never reaches a channel; the send_message tool is
  // the only delivery path from a task session). Append to the series log,
  // never deliver. The caller marks it delivered so it isn't retried.
  if (msg.kind === 'task_log') {
    const series = taskSeries(session);
    if (series !== null) {
      try {
        await appendRunLog(session.agent_group_id, series, typeof content.text === 'string' ? content.text : '');
      } catch (err) {
        log.warn('Failed to append task run log', { id: msg.id, sessionId: session.id, err });
      }
    } else {
      log.warn('task_log row outside a task session — ignoring', { id: msg.id, sessionId: session.id });
    }
    return;
  }

  // Agent-to-agent — route to target session via the agent-to-agent module.
  // Guarded by the channel_type check. If the module isn't installed the
  // `agent_destinations` table won't exist and `routeAgentMessage`'s permission
  // check will throw, which falls into the normal retry → mark-failed path.
  if (msg.channelType === 'agent') {
    if (!(await hasTable(getDb(), 'agent_destinations'))) {
      throw new Error(`agent-to-agent module not installed — cannot route message ${msg.id}`);
    }
    const { routeAgentMessage } = await import('./modules/agent-to-agent/agent-route.js');
    // The id of the copy in the other agent's inbox, so either side's runner can match a reaction to the message.
    return routeAgentMessage(
      {
        id: msg.id,
        platform_id: msg.platformId,
        content: msg.content,
        in_reply_to: msg.inReplyTo,
      },
      session,
    );
  }

  // Permission check: the source agent must be allowed to deliver to this
  // channel destination. Two ways it passes:
  //
  //   1. The target is the session's own origin chat (session.messaging_group_id
  //      matches). An agent can always reply to the chat it was spawned from;
  //      requiring a destinations row for the obvious case is a footgun.
  //
  //   2. Otherwise, the agent must have an explicit agent_destinations row
  //      targeting that messaging group. createMessagingGroupAgent() inserts
  //      these automatically when wiring, so an operator wiring additional
  //      chats to the agent doesn't need a separate ACL step.
  //
  // Failures throw — unlike a silent `return`, an Error falls into the retry
  // path in deliverSessionMessages and eventually marks the message as failed
  // (instead of marking it delivered when nothing was actually delivered,
  // which was the pre-refactor bug).
  let deliverInstance: string | undefined;
  if (msg.channelType && msg.platformId) {
    const mg = await getMessagingGroupForSend(
      session.agent_group_id,
      session.messaging_group_id,
      msg.channelType,
      msg.platformId,
    );
    if (!mg) {
      throw new Error(`unknown messaging group for ${msg.channelType}/${msg.platformId} (message ${msg.id})`);
    }
    if (mg.detached_at) {
      // The bot was removed from this conversation (a channel membership
      // module stamps detached_at when the bot leaves). Fail into the retry
      // path rather than sending into a channel that will reject us; rejoin
      // clears the stamp.
      throw new Error(
        `messaging group ${mg.id} is detached (bot removed from ${mg.channel_type}/${mg.platform_id} at ${mg.detached_at})`,
      );
    }
    const isOriginChat = session.messaging_group_id === mg.id;
    // Guarded: without the agent-to-agent module, `agent_destinations`
    // doesn't exist and we permit all non-origin channel sends (the
    // origin-chat case is always allowed regardless). Inlined SQL instead
    // of importing `hasDestination` so core doesn't depend on the module.
    if (!isOriginChat && (await hasTable(getDb(), 'agent_destinations'))) {
      const row = await getDb().get(
        'SELECT 1 FROM agent_destinations WHERE agent_group_id = ? AND target_type = ? AND target_id = ? LIMIT 1',
        session.agent_group_id,
        'channel',
        mg.id,
      );
      if (!row) {
        throw new Error(
          `unauthorized channel destination: ${session.agent_group_id} cannot send to ${mg.channel_type}/${mg.platform_id}`,
        );
      }
    }
    deliverInstance = mg.instance;
  }

  // The id is the seat's own choice, so a card could name an approval.
  if (content.type === 'ask_question' && (content.questionId !== msg.id || !QUESTION_ID.test(msg.id))) {
    throw new Undeliverable("a question card must carry its own row's id, as ask_user_question makes it");
  }

  // Track pending questions for ask_user_question flow.
  // Guarded: without the interactive module, `pending_questions` doesn't
  // exist and we skip persistence — the card still delivers to the user,
  // but the response path has nowhere to land and will log unclaimed.
  if (content.type === 'ask_question' && (await hasTable(getDb(), 'pending_questions'))) {
    const title = content.title as string | undefined;
    const rawOptions = content.options as unknown;
    if (!title || !Array.isArray(rawOptions)) {
      log.error('ask_question missing required title/options — not persisting', {
        questionId: content.questionId,
      });
    } else {
      const inserted = await createPendingQuestion({
        question_id: content.questionId,
        session_id: session.id,
        message_out_id: msg.id,
        platform_id: msg.platformId,
        channel_type: msg.channelType,
        thread_id: msg.threadId,
        title,
        question: typeof content.question === 'string' ? content.question : '',
        options: normalizeOptions(rawOptions as never),
        created_at: new Date().toISOString(),
      });
      if (inserted) {
        log.info('Pending question created', { questionId: content.questionId, sessionId: session.id });
      }
    }
    // The id may be another session's question. A retry finds its own row.
    const stored = await getPendingQuestion(msg.id);
    if (stored && (stored.session_id !== session.id || stored.message_out_id !== msg.id)) {
      throw new Undeliverable('another question already has this id');
    }
  }

  // Channel delivery
  if (!msg.channelType || !msg.platformId) throw new Undeliverable('the message has no channel or address');

  // Read file attachments from outbox if the content declares files.
  // File I/O lives in session-manager.ts (symmetric with inbound
  // extractAttachmentFiles) — delivery just hands buffers to the adapter.
  const files =
    Array.isArray(content.files) && content.files.length > 0
      ? readOutboxFiles(session.agent_group_id, session.id, msg.id, content.files as string[])
      : undefined;

  // Agent-asked questions keep their own markup; host-built cards never come
  // through here, so only they get a channel's card-text escape.
  const deliveredContent =
    content.type === 'ask_question'
      ? JSON.stringify({ ...content, fromAgent: true })
      : withPlatformMessageId(content, msg.content, session.agent_group_id);
  // A row id is unique only within its session's mailbox; the session id makes it unique host-wide.
  const deliveryId = `${session.id}:${msg.id}`;
  const platformMsgId = await deliveryAdapter.deliver(
    msg.channelType,
    msg.platformId,
    msg.threadId,
    msg.kind,
    deliveredContent,
    files,
    deliverInstance,
    deliveryId,
  );
  log.info('Message delivered', {
    id: msg.id,
    channelType: msg.channelType,
    platformId: msg.platformId,
    platformMsgId,
    fileCount: files?.length,
  });

  clearOutbox(session.agent_group_id, session.id, msg.id);

  return platformMsgId;
}

/**
 * Post-delivery hooks.
 *
 * Registered modules observe each successfully delivered user-facing
 * message (non-system, non-agent, non-task_log) right after it is marked
 * delivered, with a first-delivery flag. This gives channel modules a
 * supported seam for one-time follow-through on a session's first outbound
 * message (e.g. onboarding affordances) without hardcoding platform
 * behavior in the delivery core.
 *
 * Hooks come after the fact: each invocation is wrapped in try/catch, so a
 * failing hook can never affect delivery, markDelivered, or retries.
 */
export interface PostDeliveryInfo {
  /**
   * True when this is the first message ever marked delivered in this
   * session. One row carries it, except while rows sent before any landed
   * are parked past their delivery deadline: each of those, and the next
   * row that goes out, can carry it too. Every delivered row counts toward
   * the flag (including system rows the hook itself never fires for); the
   * hook only ever observes user-facing rows.
   */
  firstDelivery: boolean;
}

export type PostDeliveryHook = (msg: OutboundMessage, session: Session, info: PostDeliveryInfo) => void | Promise<void>;

const postDeliveryHooks: PostDeliveryHook[] = [];

export function registerPostDeliveryHook(hook: PostDeliveryHook): void {
  postDeliveryHooks.push(hook);
}

/**
 * Delivery action registry.
 *
 * Modules register handlers for system-kind outbound message actions via
 * `registerDeliveryAction`. Unknown actions log "Unknown system action".
 *
 * Privileged delivery actions (create_agent, install_packages,
 * add_mcp_server) register with a guard spec: every path to the handler body
 * — dispatch, approved replay, test lookup — goes through the guard consult
 * (allow / hold / deny), so there is no unguarded route to it. On approve,
 * the continuation re-enters the same entry carrying the approval row as its
 * grant (`reenterGuardedDeliveryAction`), so the structural checks are
 * re-run live. Plain actions (the cli_request bridge — its inner
 * commands are guarded at dispatch) register with an
 * explicit `unguarded(<reason>)` declaration instead of a spec — omission is
 * not representable, so the decision to run unguarded is visible, and
 * justified, at the registration site.
 */
/**
 * Handlers run with NO mailbox session held — they (and anything they call,
 * e.g. writeSessionMessage or dispatch) open their own sessions. Never
 * accept or capture an open MailboxSession here: implementations may
 * serialize session() per key, and a held session would deadlock them.
 */
export type DeliveryActionHandler = (content: Record<string, unknown>, session: Session) => Promise<void>;

type DeliveryEntry =
  { guard: Unguarded; handler: DeliveryActionHandler } | { guard: DeliveryGuardSpec; handler: GuardedDeliveryHandler };

const deliveryActions = new Map<string, DeliveryEntry>();

function isUnguardedEntry(entry: DeliveryEntry): entry is Extract<DeliveryEntry, { guard: Unguarded }> {
  return isUnguarded(entry.guard);
}

/** See the batch-preview invocation in the delivery poll for semantics. */
type DeliveryBatchPreviewHook = (
  batch: Array<{ kind: string; content: string }>,
  session: Session,
) => void | Promise<void>;
const batchPreviewHooks: DeliveryBatchPreviewHook[] = [];
export function registerDeliveryBatchPreview(hook: DeliveryBatchPreviewHook): void {
  batchPreviewHooks.push(hook);
}

export function registerDeliveryAction(action: string, handler: DeliveryActionHandler, unguardedDecl: Unguarded): void;
export function registerDeliveryAction(action: string, handler: GuardedDeliveryHandler, spec: DeliveryGuardSpec): void;
export function registerDeliveryAction(
  action: string,
  handler: DeliveryActionHandler | GuardedDeliveryHandler,
  guardDecl: DeliveryGuardSpec | Unguarded,
): void {
  const existing = deliveryActions.get(action);
  if (existing) {
    // Replacing a guard-wrapped action with an unguarded handler would
    // disarm the guard while its catalog entry still exists — refuse. A
    // skill that wants to extend a guarded action must compose at the
    // module's exported functions instead, or re-register with a guard spec
    // of its own.
    if (isUnguarded(guardDecl) && !isUnguardedEntry(existing)) {
      throw new Error(
        `delivery action "${action}" is guard-wrapped; re-registering it without a guard spec would disarm the guard`,
      );
    }
    log.warn('Delivery action handler overwritten', { action });
  }
  // The overloads pair each handler shape with its declaration; the merged
  // implementation signature erases that pairing, hence the one cast.
  deliveryActions.set(action, { guard: guardDecl, handler } as DeliveryEntry);
}

/**
 * Approve continuation for a guard-wrapped delivery action: re-enter the
 * entry with the approval row as the grant. The guard treats the grant as
 * hold-satisfied but re-runs the structural checks, so approve-then-revoke
 * does not execute. Domains register this as their approval handler in the
 * same line that registers the action.
 */
export function reenterGuardedDeliveryAction(action: string) {
  return async (ctx: { session: Session; payload: Record<string, unknown>; approval: PendingApproval }) => {
    const entry = deliveryActions.get(action);
    if (!entry || isUnguardedEntry(entry)) {
      log.warn('Approved replay for an action that is not guard-wrapped — dropping', { action });
      return;
    }
    await runGuarded(action, entry.guard, entry.handler, ctx.payload, ctx.session, ctx.approval);
  };
}

/**
 * The invocable for a registered action — the raw handler for unguarded
 * entries, the guard-consulting path for guarded ones. Dispatch and tests
 * both come through here; there is no route around the guard.
 */
export function getDeliveryAction(action: string): DeliveryActionHandler | undefined {
  const entry = deliveryActions.get(action);
  if (!entry) return undefined;
  if (isUnguardedEntry(entry)) return entry.handler;
  return (content, session) => runGuarded(action, entry.guard, entry.handler, content, session, null);
}

/**
 * Handle system actions from the container agent.
 * These are written to messages_out because the container can't write to inbound.db.
 * The host applies them to inbound.db here.
 */
async function handleSystemAction(content: Record<string, unknown>, session: Session): Promise<void> {
  const action = content.action as string;
  log.info('System action from agent', { sessionId: session.id, action });

  const registered = getDeliveryAction(action);
  if (registered) {
    await registered(content, session);
    return;
  }

  log.warn('Unknown system action', { action });
}

export function stopDeliveryPolls(): void {
  activePolling = false;
  sweepPolling = false;
}

/**
 * The router stores inbound rows as `<platform message id>:<agent group id>`
 * (see messageIdForAgent in router.ts), and the agent's add_reaction tool
 * hands that row id back as the target. The platform only knows the part
 * before the suffix — Telegram answers "message to react not found" — so
 * strip it before the adapter sees the operation.
 */
export function withPlatformMessageId(content: unknown, raw: string, agentGroupId: string): string {
  if (!content || typeof content !== 'object') return raw;
  const { operation, messageId } = content as { operation?: unknown; messageId?: unknown };
  const suffix = `:${agentGroupId}`;
  if (!operation || typeof messageId !== 'string' || !messageId.endsWith(suffix)) return raw;
  return JSON.stringify({ ...content, messageId: messageId.slice(0, -suffix.length) });
}
