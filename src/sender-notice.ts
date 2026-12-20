/**
 * The sender's line about a message the sweep gave up on (src/reconcile-session.ts). A person hears it in the chat and
 * thread they wrote in, sent straight through the channel adapter: a row in the outbound mailbox would enter
 * delivery's retry queue. A peer seat gets one failure notice in its own session's existing mailbox, waking nothing.
 * The sweep calls this after the dying session's mailbox hold ends, and only for a message that asked for a turn and
 * is not itself a failure notice, so a notice is never answered with a notice.
 */
import { TIMEZONE } from './config.js';
import { getMessagingGroupForSend } from './db/messaging-groups.js';
import { getSession } from './db/sessions.js';
import { failureNotice, getDeliveryAdapter } from './delivery.js';
import { log } from './log.js';
import { withExistingMailboxSession } from './session-manager.js';
import type { MessageRetry } from './mailbox/index.js';
import type { Session } from './types.js';

const FIRST_WORDS_CHARS = 40;

export type Sender =
  { kind: 'peer'; sessionId: string } | { kind: 'person'; channelType: string; platformId: string } | null;

/** A row another session wrote came from a peer seat; a chat row from a channel came from a person; else nobody. */
export function senderOf(msg: MessageRetry): Sender {
  if (msg.sourceSessionId) return { kind: 'peer', sessionId: msg.sourceSessionId };
  const fromChat = msg.kind === 'chat' || msg.kind === 'chat-sdk';
  if (fromChat && msg.channelType && msg.channelType !== 'agent' && msg.platformId) {
    return { kind: 'person', channelType: msg.channelType, platformId: msg.platformId };
  }
  return null;
}

/**
 * "Your message at HH:MM ('first words…') was not processed.", the time in the host's zone. A peer's line names the
 * agent it was sent to. A message with no text (an attachment alone) is named by its time.
 */
export function notProcessedLine(msg: MessageRetry, timeZone: string, to?: string): string {
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(Date.parse(msg.timestamp));
  const text = JSON.parse(msg.content).text;
  const chars = typeof text === 'string' ? Array.from(text.replace(/\s+/g, ' ').trim()) : [];
  const words =
    chars.length > FIRST_WORDS_CHARS ? `${chars.slice(0, FIRST_WORDS_CHARS).join('').trimEnd()}…` : chars.join('');
  const quoted = words ? ` ('${words}')` : '';
  return `Your message${to ? ` to ${to}` : ''} at ${time}${quoted} was not processed.`;
}

/** Never throws. Tells the sender of each message the sweep gave up on in `session` (of agent `agentName`). */
export async function tellSenders(session: Session, agentName: string, givenUp: MessageRetry[]): Promise<void> {
  for (const msg of givenUp) {
    try {
      const sender = senderOf(msg);
      if (sender?.kind === 'person') await tellPerson(session, msg, sender.channelType, sender.platformId);
      if (sender?.kind === 'peer') await tellPeer(session, agentName, msg, sender.sessionId);
    } catch (err) {
      log.warn('Failed to tell the sender a message was given up', { messageId: msg.id, sessionId: session.id, err });
    }
  }
}

async function tellPerson(session: Session, msg: MessageRetry, channelType: string, platformId: string): Promise<void> {
  const adapter = getDeliveryAdapter();
  const mg = await getMessagingGroupForSend(
    session.agent_group_id,
    session.messaging_group_id,
    channelType,
    platformId,
  );
  if (!adapter || !mg || mg.detached_at) {
    log.warn('Sender not told: no delivery adapter, or no attached chat', {
      messageId: msg.id,
      sessionId: session.id,
      adapter: adapter !== null,
      messagingGroupId: mg?.id,
      detachedAt: mg?.detached_at,
    });
    return;
  }
  const text = `${notProcessedLine(msg, TIMEZONE)} Please send it again.`;
  await adapter.deliver(
    channelType,
    platformId,
    msg.threadId,
    'chat',
    JSON.stringify({ text }),
    undefined,
    mg.instance,
  );
}

/**
 * The line goes to the session that sent the message, when it is live: active, of the agent group the row names as
 * its sender, and with its mailbox still there. A self-send's source is the dying session, which has its own line.
 * It asks for nothing: an agent told to resend would resend a message the target may die on again.
 */
async function tellPeer(
  session: Session,
  agentName: string,
  msg: MessageRetry,
  sourceSessionId: string,
): Promise<void> {
  const source = await getSession(sourceSessionId);
  if (!source || source.status !== 'active' || source.agent_group_id !== msg.platformId || source.id === session.id)
    return;
  const notice = failureNotice(source.agent_group_id, notProcessedLine(msg, TIMEZONE, agentName));
  await withExistingMailboxSession(source.agent_group_id, source.id, (mailbox) => mailbox.insertMessage(notice));
}
