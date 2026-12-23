/**
 * Interactive module — generic ask_user_question flow.
 *
 * Container-side `ask_user_question` writes a chat-sdk card to outbound.db +
 * polls inbound.db for a `question_response` system message. On the host side
 * this module handles the button-click response: look up the pending_questions
 * row and write the response into the session's inbound.db. It wakes nothing: a
 * tool still waiting sits in a running container, and no one else reads the row.
 * A tap counts only from someone whose typed message would reach the agent.
 *
 * The `createPendingQuestion` call in `deliverMessage` (delivery.ts) stays
 * inline in core — it's 15 lines guarded by `hasTable('pending_questions')`,
 * modularizing it adds more registry surface than it saves.
 */
import { getDb, hasTable } from '../../db/connection.js';
import { isUniqueViolation } from '../../db/errors.js';
import { getMessagingGroupAgentByPair, getMessagingGroupByPlatform } from '../../db/messaging-groups.js';
import { deletePendingQuestion, getPendingQuestion, getSession } from '../../db/sessions.js';
import { registerResponseHandler, type ResponseOutcome, type ResponsePayload } from '../../response-registry.js';
import { log } from '../../log.js';
import { withExistingMailboxSession, writeSessionMessage } from '../../session-manager.js';
import type { PendingQuestion } from '../../types.js';
import { namespacedUserId } from '../approvals/response-handler.js';
import { canAccessAgentGroup } from '../permissions/access.js';

/** Questions whose answer is being written: of two clicks, only the first answers. */
const answering = new Set<string>();

/**
 * Whether the router would let this person's typed message in, by reads alone: its own gates record a stranger and may
 * ask an approver about them.
 */
async function mayAnswer(payload: ResponsePayload, pq: PendingQuestion, agentGroupId: string): Promise<boolean> {
  const userId = namespacedUserId(payload);
  if (userId && (await canAccessAgentGroup(userId, agentGroupId)).allowed) return true;
  // Anyone else only where the chat and its wiring take anyone. Bots can share a chat, each with its own settings.
  const mg = await getMessagingGroupByPlatform(pq.channel_type ?? '', pq.platform_id ?? '', payload.instance);
  if (mg?.unknown_sender_policy !== 'public') return false;
  return (await getMessagingGroupAgentByPair(mg.id, agentGroupId))?.sender_scope === 'all';
}

async function handleInteractiveResponse(payload: ResponsePayload): Promise<ResponseOutcome | false> {
  if (!(await hasTable(getDb(), 'pending_questions'))) return false;
  // Not a question (an approval card): its own handler decides, never this claim.
  const pq = await getPendingQuestion(payload.questionId);
  if (!pq) return false;
  const session = await getSession(pq.session_id);
  // Before the claim, so a stranger's tap still being checked can't make a real answer do nothing.
  if (session && !(await mayAnswer(payload, pq, session.agent_group_id))) {
    log.info('Question tap ignored: this person may not talk to the agent', {
      questionId: payload.questionId,
      userId: payload.userId,
      sessionId: session.id,
    });
    return 'ignored';
  }
  // Claimed, then read again, and the row deleted only once the answer is
  // written: a click that read it earlier can't answer twice, and a write that
  // fails (the mailbox busy) leaves the question open to answer again.
  if (answering.has(payload.questionId)) return 'ignored';
  answering.add(payload.questionId);
  try {
    if (!(await getPendingQuestion(payload.questionId))) return false;

    if (!session) {
      log.warn('Session not found for pending question', { questionId: payload.questionId, sessionId: pq.session_id });
      await deletePendingQuestion(payload.questionId);
      return 'closed'; // ours, but the session that asked is gone
    }

    // One id per question: the mailbox refuses a second answer.
    const answerId = `qr-${payload.questionId}`;
    try {
      // The runner marks the answer's id done once nothing waits for it.
      const doneWaiting = await withExistingMailboxSession(session.agent_group_id, session.id, (mailbox) =>
        mailbox.getTerminalProcessingAcks().some((ack) => ack.messageId === answerId),
      );
      if (doneWaiting) {
        await deletePendingQuestion(payload.questionId);
        return 'closed';
      }
      await writeSessionMessage(session.agent_group_id, session.id, {
        id: answerId,
        kind: 'system',
        timestamp: new Date().toISOString(),
        platformId: pq.platform_id,
        channelType: pq.channel_type,
        threadId: pq.thread_id,
        content: JSON.stringify({
          type: 'question_response',
          questionId: payload.questionId,
          selectedOption: payload.value,
          userId: payload.userId ?? '',
        }),
      });
      // eslint-disable-next-line no-catch-all/no-catch-all -- logged; the card keeps its buttons for another try
    } catch (err) {
      if (isUniqueViolation(err)) {
        // Answered already, but that click failed after the write (the row's
        // delete or the activity stamp): close the card.
        await deletePendingQuestion(payload.questionId);
        return 'closed';
      }
      log.error('Question answer could not be written to the agent', { questionId: payload.questionId, err });
      return 'ignored';
    }
    // Written: the card can show the answer.
    payload.accepted?.();
    await deletePendingQuestion(payload.questionId);
    log.info('Question response routed', {
      questionId: payload.questionId,
      selectedOption: payload.value,
      sessionId: session.id,
    });
    return 'accepted';
  } finally {
    answering.delete(payload.questionId);
  }
}

registerResponseHandler(handleInteractiveResponse);
