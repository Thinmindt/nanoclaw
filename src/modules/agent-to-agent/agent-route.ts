/**
 * Agent-to-agent message routing.
 *
 * Outbound messages with `channel_type === 'agent'` target another agent
 * group rather than a channel. Permission is enforced via `agent_destinations` —
 * the source agent must have a row for the target. Content is copied into the
 * target's inbound DB; if the source message had `files` (from `send_file`),
 * the actual bytes are copied from the source's outbox into the target's
 * `inbox/<a2a-msg-id>/` directory and surfaced to the target agent as
 * `attachments` (existing formatter convention — see formatter.ts:230).
 * The target agent can then forward the file onward via its own `send_file`
 * call using the absolute `/workspace/inbox/<a2a-msg-id>/<filename>` path.
 *
 * Self-messages need no destination row (used for system notes injected back
 * into an agent's own session, e.g. post-approval follow-up prompts).
 *
 * Each edge (sender → target, a self-send included) takes at most
 * `EDGE_SENDS_PER_HOUR` held or delivered sends an hour, counted in memory, so
 * a host restart resets it. A send past the limit is refused and the sender
 * gets one note per edge per window saying when it resets.
 *
 * A reaction (./reaction.ts) goes to the session that wrote the message it is
 * on, wakes nobody, and never becomes the return path for a later message.
 *
 * A send held for approval whose card can't show the whole message is refused
 * the same way, with a note each time, and counts toward that limit.
 *
 * Core delivery.ts dispatches into this via a dynamic import guarded by a
 * `channel_type === 'agent'` check. When the module is absent the check in
 * core throws with a "module not installed" message so retry → mark failed.
 */
import { AnchoredDir, copyRegularFile } from '../../anchored-dir.js';
import { fenceForCard, quoteForCard } from '../../card-text.js';
import { MAX_CARD_QUESTION_LENGTH } from '../../channels/ask-question.js';
import { inboxFolderName, isSafeAttachmentName } from '../../attachment-safety.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import { getSession } from '../../db/sessions.js';
import { requestWake } from '../../request-wake.js';
import { GuardDenyError, guard } from '../../guard/index.js';
import { log } from '../../log.js';
import { resolveSession, sessionDir, withExistingMailboxSession, writeSessionMessage } from '../../session-manager.js';
import type { PendingApproval, Session } from '../../types.js';
import { notifyAgent, requestApproval } from '../approvals/index.js';
import { A2A_MESSAGE_GATE_ACTION, a2aSend } from './guard.js';
import { parseReaction } from './reaction.js';

export { isSafeAttachmentName };
export { A2A_MESSAGE_GATE_ACTION } from './guard.js';

export interface ForwardedAttachment {
  name: string;
  filename: string;
  type: 'file';
  localPath: string;
}

/**
 * Copy file attachments from the source agent's outbox into the target
 * agent's inbox. Returns attachments using the formatter's existing
 * `{name, type, localPath}` convention — target agent reads `localPath`
 * as relative to `/workspace/`, matching how channel-inbound attachments
 * are surfaced today.
 *
 * Missing source files and unsafe (path-traversal) filenames are skipped
 * with a warning rather than failing the whole route — a bad filename
 * reference shouldn't kill the accompanying text.
 */
export function forwardAttachedFiles(
  source: { agentGroupId: string; sessionId: string; messageId: string; filenames: string[] },
  target: { agentGroupId: string; sessionId: string; messageId: string },
): ForwardedAttachment[] {
  if (source.filenames.length === 0) return [];

  if (!isSafeAttachmentName(source.messageId)) {
    log.warn('agent-route: rejecting unsafe source outbox message id', { sourceMsgId: source.messageId });
    return [];
  }
  const targetFolder = inboxFolderName(target.messageId);
  if (targetFolder === null) {
    log.warn('agent-route: rejecting unsafe target inbox message id', { targetMsgId: target.messageId });
    return [];
  }

  // Both agents can write their own session folders, so either could turn
  // `outbox`, `inbox` or a message dir into a symlink at any time. Each side is
  // opened as an AnchoredDir (symlinks refused) and used only through it, the
  // same way as the channel-inbound path (#2828, CWE-59).
  let sourceDir: AnchoredDir | null;
  try {
    sourceDir = AnchoredDir.open(sessionDir(source.agentGroupId, source.sessionId), ['outbox', source.messageId]);
  } catch (err) {
    log.warn('agent-route: rejecting unsafe source outbox dir', { sourceMsgId: source.messageId, err });
    return [];
  }
  if (!sourceDir) {
    log.warn('agent-route: source outbox dir missing, no files forwarded', { sourceMsgId: source.messageId });
    return [];
  }

  let targetDir: AnchoredDir | null = null;
  try {
    targetDir = AnchoredDir.open(sessionDir(target.agentGroupId, target.sessionId), ['inbox', targetFolder], true);
  } catch (err) {
    log.warn('agent-route: rejecting unsafe target inbox dir', {
      targetGroup: target.agentGroupId,
      targetSession: target.sessionId,
      targetMsgId: target.messageId,
      err,
    });
  }

  const attachments: ForwardedAttachment[] = [];
  try {
    if (!targetDir) return [];
    for (const filename of source.filenames) {
      if (!isSafeAttachmentName(filename)) {
        log.warn('agent-route: rejecting unsafe attachment filename (path traversal attempt?)', {
          sourceMsgId: source.messageId,
          filename,
        });
        continue;
      }
      try {
        // Stream source → target through both descriptors. Exclusive create on
        // the target never follows or overwrites a pre-placed entry; neither
        // side is addressed by path after its dir was opened.
        copyRegularFile(sourceDir, filename, targetDir, filename);
      } catch (err) {
        log.warn('agent-route: skipped forwarding file (missing, unsafe, or already present)', {
          sourceMsgId: source.messageId,
          targetMsgId: target.messageId,
          filename,
          err,
        });
        continue;
      }
      attachments.push({
        name: filename,
        filename,
        type: 'file',
        localPath: `inbox/${targetFolder}/${filename}`,
      });
    }
  } finally {
    sourceDir.close();
    targetDir?.close();
  }
  return attachments;
}

export interface RoutableAgentMessage {
  id: string;
  platform_id: string | null;
  content: string;
  /**
   * For replies, the id of the inbound message being replied to. The
   * container sets it per destination (`resolveDestinationThread` in
   * `container/agent-runner/src/db/session-routing.ts`): the batch's first
   * inbound id (`container/agent-runner/src/formatter.ts`) when that message
   * came from this agent, else this agent's newest inbound id, else the
   * batch's. Used here to route the reply back to the originating session —
   * see `resolveTargetSession`.
   */
  in_reply_to: string | null;
}

/**
 * Pick which session of `targetAgentGroupId` should receive this a2a message.
 *
 * Three layers, highest-fidelity first:
 *
 * 1. **Direct return-path** (in_reply_to lookup): if the message is a reply
 *    (`in_reply_to` set), open the source agent's inbound DB and read the
 *    triggering row's `source_session_id`. That column was stamped when the
 *    original outbound was routed — it's the session that started the
 *    conversation, and replies should land there even when the target has
 *    multiple active sessions. A seat broadcast's row carries its poster's
 *    session the same way, for a message whose `in_reply_to` names that row.
 *
 * 2. **Peer-affinity fallback**: if (1) misses (in_reply_to is null or the
 *    referenced row has no source session), look up the most recent a2a
 *    inbound *from the target agent group* in source's inbound and use its
 *    `source_session_id`. The intuition: the last time this peer talked to
 *    me, which target session was driving? Route the reply there, since
 *    that's the session most plausibly in active conversation.
 *
 * 3. **Newest active session**: legacy heuristic. Used when no prior a2a
 *    has been recorded with `source_session_id` (e.g. fresh installs,
 *    pre-migration data).
 */
async function resolveTargetSession(
  msg: RoutableAgentMessage,
  sourceSession: Session,
  targetAgentGroupId: string,
): Promise<Session> {
  const originSessionId = await withExistingMailboxSession(sourceSession.agent_group_id, sourceSession.id, (srcDb) => {
    let origin: string | null = null;
    if (msg.in_reply_to) {
      origin = srcDb.getInboundSourceSessionId(msg.in_reply_to);
    }
    if (!origin) {
      // Peer-affinity fallback — runs when in_reply_to is null or names a
      // row with no source session (a person's channel message, a task run).
      origin = srcDb.getMostRecentPeerSourceSessionId(targetAgentGroupId);
    }
    return origin;
  });
  if (originSessionId) {
    const candidate = await getSession(originSessionId);
    if (candidate && candidate.agent_group_id === targetAgentGroupId && candidate.status === 'active') {
      return candidate;
    }
  }
  return (await resolveSession(targetAgentGroupId, null, null, 'agent-shared')).session;
}

/** Returns the id of the copy in the target's inbox, or nothing when the message was held or refused. */
export async function routeAgentMessage(
  msg: RoutableAgentMessage,
  session: Session,
  opts: { grant?: PendingApproval } = {},
): Promise<string | undefined> {
  const sourceAgentGroupId = session.agent_group_id;
  const targetAgentGroupId = msg.platform_id;
  if (!targetAgentGroupId) {
    throw new Error(`agent-to-agent message ${msg.id} is missing a target agent group id`);
  }

  // The a2a.send decision (guard.ts) carries the checks verbatim in their
  // original order: destination ACL deny, target-exists deny, self-send
  // allow, agent_message_policies hold. An approved replay carries the
  // grant — the hold is satisfied but the structure is re-checked live, so
  // revoking a destination between hold and approve blocks delivery.
  const decision = await guard(a2aSend, {
    actor: { kind: 'agent', agentGroupId: sourceAgentGroupId, sessionId: session.id },
    resource: { from: sourceAgentGroupId, to: targetAgentGroupId },
    payload: { id: msg.id, platform_id: targetAgentGroupId, content: msg.content, in_reply_to: msg.in_reply_to },
    grant: opts.grant ?? null,
  });

  if (decision.effect === 'deny') {
    throw new GuardDenyError(decision.reason);
  }
  parseReaction(msg.content); // Throws on a malformed one, before it is counted or put on a card.

  // The approved replay of a held send carries the grant; the send was counted
  // when it was held. A delivered send is counted once delivered, so a throw
  // that the delivery loop retries costs the edge nothing.
  const window = opts.grant ? null : edgeWindow(sourceAgentGroupId, targetAgentGroupId, Date.now());
  if (window && window.sends >= EDGE_SENDS_PER_HOUR) {
    // Refuse by returning, as the hold does, so the delivery loop consumes the row.
    const resetsAt = new Date(window.startedAt + HOUR_MS).toISOString();
    log.warn('Agent message refused: edge over its hourly limit', {
      from: sourceAgentGroupId,
      to: targetAgentGroupId,
      msgId: msg.id,
      resetsAt,
    });
    if (!window.told) {
      const targetName = (await getAgentGroup(targetAgentGroupId))?.name;
      await notifyAgent(
        session,
        `Not delivered: you have sent "${targetName}" ${EDGE_SENDS_PER_HOUR} messages this hour, the limit for one agent to another. Messages to it are refused until ${resetsAt}, and this note is not repeated before then.`,
      );
      window.told = true;
    }
    return;
  }

  // A held send counts before its card request, which leaves the hold branch
  // as it was: a card request that throws is retried and counts each time.
  if (window && decision.effect === 'hold') window.sends++;

  // Gated edge: hold the message and return (not throw) so the delivery loop
  // consumes the outbound row; `applyA2aMessageGate` re-enters here with the
  // grant on approve.
  if (decision.effect === 'hold') {
    const sourceName = (await getAgentGroup(sourceAgentGroupId))?.name ?? sourceAgentGroupId;
    const targetName = (await getAgentGroup(targetAgentGroupId))?.name ?? targetAgentGroupId;
    const card = buildGateQuestion(sourceName, targetName, msg.content);
    if ('refusal' in card) {
      log.warn('Agent message refused: too long for its approval card', {
        from: sourceAgentGroupId,
        to: targetAgentGroupId,
        msgId: msg.id,
      });
      await notifyAgent(session, card.refusal);
      return;
    }
    await requestApproval({
      session,
      agentName: sourceName,
      action: A2A_MESSAGE_GATE_ACTION,
      approverUserId: decision.approverUserId,
      title: GATE_CARD_TITLE,
      question: card.question,
      payload: {
        id: msg.id,
        platform_id: targetAgentGroupId,
        content: msg.content,
        in_reply_to: msg.in_reply_to,
      },
    });
    log.info('Agent message held for approval', {
      from: sourceAgentGroupId,
      to: targetAgentGroupId,
      msgId: msg.id,
    });
    return;
  }

  const inboxId = await performAgentRoute(msg, session, targetAgentGroupId);
  if (window) window.sends++;
  return inboxId;
}

/**
 * Sends one agent may make to another in an hour. The live install's busiest
 * edge sent 16 in its busiest hour over the week of 2026-11-22 to 11-29.
 */
export const EDGE_SENDS_PER_HOUR = 30;
const HOUR_MS = 60 * 60 * 1000;

interface EdgeWindow {
  startedAt: number;
  sends: number;
  /** Whether the sender has had this window's refusal note. */
  told: boolean;
}

const edgeWindows = new Map<string, EdgeWindow>();

/** The edge's current hour, opened fresh when there is none or the last has run out. */
function edgeWindow(from: string, to: string, now: number): EdgeWindow {
  const key = `${from} ${to}`;
  let window = edgeWindows.get(key);
  if (!window || now - window.startedAt >= HOUR_MS) {
    window = { startedAt: now, sends: 0, told: false };
    edgeWindows.set(key, window);
  }
  return window;
}

/** Forget every edge's count. For tests; a host restart does the same. */
export function resetEdgeCounts(): void {
  edgeWindows.clear();
}

const GATE_CARD_BODY_MAX = 1500;
const GATE_CARD_TITLE = 'Message approval';

function parseMessageContent(contentStr: string): { text: string; files: string[] } {
  try {
    const parsed = JSON.parse(contentStr) as { text?: unknown; files?: unknown };
    return {
      text: typeof parsed.text === 'string' ? parsed.text : '',
      files: Array.isArray(parsed.files) ? parsed.files.filter((f): f is string => typeof f === 'string') : [],
    };
  } catch {
    return { text: contentStr, files: [] };
  }
}

/**
 * The approval card's text for a held message, or the note refusing the
 * message when the card can't show all of it. Exported for tests.
 */
export function buildGateQuestion(
  sourceName: string,
  targetName: string,
  contentStr: string,
): { question: string } | { refusal: string } {
  const reaction = parseReaction(contentStr);
  const { text, files } = reaction
    ? { text: `reaction: ${reaction.emoji}`, files: [] }
    : parseMessageContent(contentStr);
  const source = quoteForCard(sourceName);
  const target = quoteForCard(targetName);
  const head = `Agent ${source} wants to send a message to ${target}:\n\n`;
  const tailLines = files.length > 0 ? ['', `Attachments: ${files.map(quoteForCard).join(', ')}`] : [];
  tailLines.push(
    '',
    `Approve, Reject, or "Reject with reason…" to decline and then type a short reason I'll relay to ${source}.`,
  );
  const tail = `\n${tailLines.join('\n')}`;
  // The body gets whatever the card limit leaves once title, frame and fence
  // count; escaping can grow text several times, so the escaped text is measured.
  const emptyFence = fenceForCard('').length;
  const room = MAX_CARD_QUESTION_LENGTH - GATE_CARD_TITLE.length - head.length - tail.length - emptyFence;
  const limit = Math.min(GATE_CARD_BODY_MAX, room);
  const body = fenceForCard(text);
  const shown = body.length - emptyFence;
  if (shown > limit) {
    return {
      refusal:
        `Not sent to ${target}: this message needs approval, and the approval card can't show all of it. ` +
        `Its text takes ${shown} characters on the card, and the limit for this message is ${limit}. ` +
        'Shorten the message or split it into several. ' +
        'Code formatting counts extra (each backtick takes 6 characters), and long agent or attachment names lower the limit. ' +
        `The message began: ${quoteForCard(text.slice(0, 80))}`,
    };
  }
  return { question: head + body + tail };
}

/**
 * Cross-session route: pick the target session, forward files, write to its
 * inbound DB, wake it unless the message is a reaction. Returns the id of the
 * copy that landed. Module-private — the only door is routeAgentMessage's
 * guard decision (the approve continuation re-enters with a grant rather
 * than calling this directly).
 */
async function performAgentRoute(
  msg: RoutableAgentMessage,
  session: Session,
  targetAgentGroupId: string,
): Promise<string> {
  // add-scout-gate skill: an answer from a gated agent arrives as bounded plain text.
  const { sanitizeA2aContent } = await import('../a2a-gate/index.js');
  msg = { ...msg, content: await sanitizeA2aContent(session.agent_group_id, msg.content) };
  const reaction = parseReaction(msg.content);
  // It answers the message it is on, so it goes to the session that wrote that one.
  if (reaction) msg = { ...msg, in_reply_to: reaction.messageId };

  // A chat delete can remove the target session while the write is landing, which
  // leaves the message in an inbox nothing reads; route it once more if so.
  for (let attempt = 1; attempt <= 2; attempt++) {
    const targetSession = await resolveTargetSession(msg, session, targetAgentGroupId);
    const a2aMsgId = `a2a-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    // If the source message references files (via `send_file`), forward the
    // bytes from the source's outbox into the target's inbox so the target
    // agent can actually see and re-send them. Without this, agent-to-agent
    // file attachments look like they arrive but the target has no way to
    // read the bytes — they live in a session dir it doesn't mount.
    const forwardedContent = forwardFileAttachments(msg, a2aMsgId, session, targetAgentGroupId, targetSession.id);

    await writeSessionMessage(targetAgentGroupId, targetSession.id, {
      id: a2aMsgId,
      kind: 'chat',
      timestamp: new Date().toISOString(),
      platformId: session.agent_group_id,
      channelType: 'agent',
      threadId: null,
      content: forwardedContent,
      trigger: !reaction,
      // Null keeps a reaction from drawing the target's next message to this session.
      sourceSessionId: reaction ? null : session.id,
    });
    log.info('Agent message routed', {
      from: session.agent_group_id,
      to: targetAgentGroupId,
      targetSession: targetSession.id,
      a2aMsgId,
      forwardedFileCount: countForwardedFiles(forwardedContent),
    });
    const fresh = await getSession(targetSession.id);
    if (fresh) {
      if (!reaction) await requestWake(fresh, 'inbound-message');
      return a2aMsgId;
    }
    log.warn('Agent message target session was deleted while routing', {
      to: targetAgentGroupId,
      targetSession: targetSession.id,
      a2aMsgId,
      attempt,
    });
    // Its container may still poll that inbox until the sweep stops it; fail the copy so
    // only the re-routed one runs.
    await withExistingMailboxSession(targetAgentGroupId, targetSession.id, (m) => m.markMessageFailed(a2aMsgId));
  }
  // Throwing leaves the source message undelivered, so delivery retries it.
  throw new Error(`agent-to-agent message ${msg.id}: target session deleted on every routing attempt`);
}

/**
 * Parse source content, copy any referenced `files` from source outbox to
 * target inbox, and return a JSON string with an `attachments` array added
 * (formatter.ts:223 already knows how to render this shape).
 *
 * If the source content isn't JSON or has no files, returns the original
 * content string unchanged — this is safe to call on every route.
 */
function forwardFileAttachments(
  msg: RoutableAgentMessage,
  a2aMsgId: string,
  sourceSession: Session,
  targetAgentGroupId: string,
  targetSessionId: string,
): string {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(msg.content);
  } catch {
    return msg.content;
  }
  const files = parsed.files as unknown;
  if (!Array.isArray(files) || files.length === 0) return msg.content;
  const filenames = files.filter((f): f is string => typeof f === 'string');
  if (filenames.length === 0) return msg.content;

  const attachments = forwardAttachedFiles(
    {
      agentGroupId: sourceSession.agent_group_id,
      sessionId: sourceSession.id,
      messageId: msg.id,
      filenames,
    },
    {
      agentGroupId: targetAgentGroupId,
      sessionId: targetSessionId,
      messageId: a2aMsgId,
    },
  );

  // Merge into any existing `attachments` (unlikely in a2a context but safe).
  const existing = Array.isArray(parsed.attachments) ? (parsed.attachments as Record<string, unknown>[]) : [];
  parsed.attachments = [...existing, ...attachments];

  return JSON.stringify(parsed);
}

function countForwardedFiles(contentStr: string): number {
  try {
    const parsed = JSON.parse(contentStr);
    return Array.isArray(parsed.attachments) ? parsed.attachments.length : 0;
  } catch {
    return 0;
  }
}
