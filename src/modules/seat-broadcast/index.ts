/**
 * Seat broadcast: a listed agent's post that starts with `allseats` wakes the other listed agents in the same room,
 * the way a person's `allseats` does. The channel drops every bot's posts before the router, so the host hands the
 * post over itself once it is delivered.
 *
 * The list is the operator's: agent group ids, one a line, in `data/seat-broadcast/seats`, which no container can
 * reach. A `#` starts a comment. It is read at each post, and with no list no agent's post wakes anyone. A listed
 * agent's words reach the others with no approval card, so never list the Scout, which reads the open web.
 *
 * Two rules bound a chain. A post from a run that a broadcast woke wakes nobody. A direct message or a host note arms
 * the agent again, so the limit that always holds is BROADCASTS_PER_HOUR for each agent, counted in memory.
 */
import fs from 'fs';
import path from 'path';

import type { InboundEvent } from '../../channels/adapter.js';
import { getChannelAdapterExact } from '../../channels/channel-registry.js';
import { DATA_DIR } from '../../config.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import { getMessagingGroupAgents, getMessagingGroupsByChannel } from '../../db/messaging-groups.js';
import { isTaskThread } from '../../db/sessions.js';
import { registerPostDeliveryHook } from '../../delivery.js';
import { log } from '../../log.js';
import type { NewestWake, OutboundMessage } from '../../mailbox/index.js';
import { at } from '../../restart-warning.js';
import { wakeWithAgentPost } from '../../router.js';
import { withExistingMailboxSession } from '../../session-manager.js';
import type { MessagingGroup, MessagingGroupAgent, Session } from '../../types.js';
import { notifyAgent } from '../approvals/index.js';

const LIST_FILE = path.join(DATA_DIR, 'seat-broadcast', 'seats');
export const BROADCASTS_PER_HOUR = 4;
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

/** The post's text when it is a plain chat post that starts with the word, else null. */
function broadcastText(msg: OutboundMessage): string | null {
  if (msg.kind !== 'chat') return null;
  // An edit, a reaction, a file's caption, a card and a failure notice each carry another field.
  const { text, ...others } = JSON.parse(msg.content);
  if (typeof text !== 'string' || Object.keys(others).length > 0) return null;
  return /^\s*allseats\b/i.test(text) ? text : null;
}

function listedSeats(): string[] {
  try {
    return fs
      .readFileSync(LIST_FILE, 'utf-8')
      .split('\n')
      .map((line) => line.replace(/#.*/, '').trim());
    // eslint-disable-next-line no-catch-all/no-catch-all -- no list is the off switch, whatever the reason
  } catch (err) {
    log.warn('Seat broadcast list not read, so no seat is on it', { file: LIST_FILE, err });
    return [];
  }
}

/** Why a listed word post may wake nobody, or null when it may wake the others. */
function refusal(post: {
  listed: boolean;
  scheduled: boolean;
  newestWake: NewestWake | undefined;
  inRoom: boolean;
}): string | null {
  if (!post.listed) return 'the seat is not on the list';
  if (post.scheduled) return 'a scheduled run wrote it';
  // Another agent's row with a chat's channel type is a broadcast; a direct message has the type `agent`.
  if (post.newestWake?.sourceSessionId && post.newestWake.channelType !== 'agent') {
    return 'a broadcast woke the run that wrote it';
  }
  if (!post.inRoom) return 'its thread is not in the room';
  return null;
}

interface Broadcast {
  at: number;
  woken: Set<string>;
}

interface Hour {
  /** The seat's broadcasts by post id, oldest first. */
  broadcasts: Map<string, Broadcast>;
  /** Whether the seat has had this hour's note. */
  told: boolean;
}

const hours = new Map<string, Hour>();

/** The seat's current hour, which starts at its first broadcast. */
function currentHour(seat: string, now: number): Hour {
  let hour = hours.get(seat);
  const [first] = hour?.broadcasts.values() ?? [];
  if (!hour || !first || now - first.at >= HOUR_MS) {
    hour = { broadcasts: new Map(), told: false };
    hours.set(seat, hour);
  }
  return hour;
}

/** Forget every count. For tests; a host restart does the same. */
export function resetBroadcastCounts(): void {
  hours.clear();
}

interface Target {
  mg: MessagingGroup;
  agent: MessagingGroupAgent;
}

/**
 * The other listed seats' wirings to the room `msg` went to. Each bot has its own row for the room, and one that is not
 * running would not have brought its seat a person's post either.
 */
async function othersInRoom(msg: OutboundMessage, seat: string, listed: string[]): Promise<Target[]> {
  const rows = await getMessagingGroupsByChannel(msg.channelType!);
  const rooms = rows.filter(
    (mg) => mg.platform_id === msg.platformId && getChannelAdapterExact(mg.instance ?? mg.channel_type),
  );
  const targets = await Promise.all(
    rooms.map(async (mg) => (await getMessagingGroupAgents(mg.id)).map((agent) => ({ mg, agent }))),
  );
  return targets.flat().filter(({ agent: { agent_group_id: id } }) => id !== seat && listed.includes(id));
}

/** Wakes the other seats with a word post. Returns who woke, or why nobody did. */
async function broadcast(
  text: string,
  postId: string,
  msg: OutboundMessage,
  session: Session,
): Promise<{ woken: string[] } | { reason: string }> {
  const seat = session.agent_group_id;
  const listed = listedSeats();
  // A person's post outside any thread carries the room's address as its thread.
  const threadId = msg.threadId ?? msg.platformId!;
  const reason = refusal({
    listed: listed.includes(seat),
    scheduled: isTaskThread(session.thread_id),
    newestWake: await withExistingMailboxSession(seat, session.id, (mailbox) => mailbox.newestWake()),
    // The seat's container writes this row, and the seats it wakes answer in this thread.
    inRoom: threadId === msg.platformId || threadId.startsWith(`${msg.platformId}:`),
  });
  if (reason) return { reason };

  const targets = await othersInRoom(msg, seat, listed);
  const sender = (await getAgentGroup(seat))!.name;

  // Counted before the first wake, so posts in flight together cannot pass the limit.
  const now = Date.now();
  const hour = currentHour(seat, now);
  let already = hour.broadcasts.get(postId)?.woken;
  if (!already) {
    if (hour.broadcasts.size >= BROADCASTS_PER_HOUR) {
      await tellOverLimit(hour, session);
      return { reason: 'the seat is over its hourly limit' };
    }
    already = new Set();
    hour.broadcasts.set(postId, { at: now, woken: already });
  }

  const event: InboundEvent = {
    channelType: msg.channelType!,
    platformId: msg.platformId!,
    threadId,
    message: {
      id: postId,
      kind: 'chat',
      content: JSON.stringify({ text, sender }),
      timestamp: new Date(now).toISOString(),
    },
  };
  const woken: string[] = [];
  const wakeSeat = async (target: string) => {
    try {
      for (const { mg, agent } of targets.filter(({ agent }) => agent.agent_group_id === target)) {
        if (already.has(target)) return;
        if (!(await wakeWithAgentPost(agent, mg, event, session.id))) continue;
        already.add(target);
        woken.push(target);
      }
      // eslint-disable-next-line no-catch-all/no-catch-all -- one seat's failure must not cost the others
    } catch (err) {
      log.warn('Seat broadcast did not reach a seat', { postId, seat, target, err });
    }
  };
  // Side by side: a wake returns once the seat's container has started, which can take a while.
  await Promise.all([...new Set(targets.map(({ agent }) => agent.agent_group_id))].map(wakeSeat));
  if (woken.length > 0) return { woken };
  if (already.size > 0) return { reason: 'a retry, and no more seats woke' };
  hour.broadcasts.delete(postId);
  return { reason: 'no other listed seat in the room woke' };
}

async function tellOverLimit(hour: Hour, session: Session): Promise<void> {
  if (hour.told) return;
  hour.told = true;
  const [first] = hour.broadcasts.values();
  // Up to the next whole minute: a time as a seat is told it has no seconds.
  const resetsAt = Math.ceil((first.at + HOUR_MS) / MINUTE_MS) * MINUTE_MS;
  await notifyAgent(
    session,
    `Your allseats post is in the room but woke nobody: one agent gets ${BROADCASTS_PER_HOUR} broadcasts an hour. The next can go out at ${at(resetsAt)}. This note is not repeated before then.`,
  );
}

/** Wake the other listed seats with a delivered post, when it starts with the word. Never throws. */
export async function fanSeatPost(msg: OutboundMessage, session: Session): Promise<void> {
  const text = broadcastText(msg);
  if (text === null) return;
  // A message id is unique only inside its session.
  const postId = `${session.id}:${msg.id}`;
  const context = { postId, seat: session.agent_group_id };
  try {
    const result = await broadcast(text, postId, msg, session);
    log.info('reason' in result ? 'Seat broadcast woke nobody' : 'Seat broadcast', { ...context, ...result });
    // eslint-disable-next-line no-catch-all/no-catch-all -- the post is out already; only the fan is lost
  } catch (err) {
    log.error('Seat broadcast failed', { ...context, err });
  }
}

// Not awaited: the seat's next post must not wait for the others to wake.
registerPostDeliveryHook((msg, session) => void fanSeatPost(msg, session));
