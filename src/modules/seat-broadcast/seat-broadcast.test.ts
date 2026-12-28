/**
 * A listed seat's `allseats` post wakes the other listed seats, driven over real session mailboxes and the router's own
 * delivery. Four seats share one threaded room, each through its own bot; A, B and C are listed and D is not.
 */
import fs from 'fs';
import path from 'path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../container-runner.js', () => ({
  wakeContainer: vi.fn(),
  isContainerRunning: vi.fn().mockReturnValue(false),
  killContainer: vi.fn(),
}));
vi.mock('../../config.js', async () => ({
  ...(await vi.importActual<typeof import('../../config.js')>('../../config.js')),
  DATA_DIR: `${process.env.TEST_TMP}/nanoclaw-test-seat-broadcast`,
  GROUPS_DIR: `${process.env.TEST_TMP}/nanoclaw-test-seat-broadcast/groups`,
  TIMEZONE: 'America/New_York',
}));
// Passes through, so a test can make one write or read fail.
vi.mock('../../session-manager.js', async (importActual) => {
  const actual = await importActual<typeof import('../../session-manager.js')>();
  return {
    ...actual,
    writeSessionMessage: vi.fn(actual.writeSessionMessage),
    withExistingMailboxSession: vi.fn(actual.withExistingMailboxSession),
  };
});

import {
  initChannelAdapters,
  registerChannelAdapter,
  teardownChannelAdapters,
} from '../../channels/channel-registry.js';
import { wakeContainer } from '../../container-runner.js';
import {
  closeDb,
  createAgentGroup,
  createMessagingGroup,
  createMessagingGroupAgent,
  initTestDb,
  runMigrations,
} from '../../db/index.js';
import { updateMessagingGroupAgent } from '../../db/messaging-groups.js';
import { getSessionsByAgentGroup } from '../../db/sessions.js';
import { deliverSessionMessages, setDeliveryAdapter } from '../../delivery.js';
import { log } from '../../log.js';
import type { MessageRetry, OutboundMessage } from '../../mailbox/index.js';
import { inboundDbPath } from '../../mailbox/sqlite/paths.js';
import { routeInbound } from '../../router.js';
import { tellSenders } from '../../sender-notice.js';
import {
  resolveSession,
  resolveTaskSession,
  withExistingMailboxSession,
  withMailboxSession,
  writeOutboundDirect,
  writeSessionMessage,
} from '../../session-manager.js';
import type { Session } from '../../types.js';
import { BROADCASTS_PER_HOUR, fanSeatPost, resetBroadcastCounts } from './index.js';

const TEST_DIR = `${process.env.TEST_TMP}/nanoclaw-test-seat-broadcast`;
const LIST = path.join(TEST_DIR, 'seat-broadcast', 'seats');
const ROOM = 'chat:room';
const SEATS = ['A', 'B', 'C', 'D'];
const WORD_POST = 'allseats: the plan is up';
const WOKE_NOBODY = 'Seat broadcast woke nobody';

const wake = vi.mocked(wakeContainer);
const deliver = vi.fn();
let info: ReturnType<typeof vi.spyOn>;
let warn: ReturnType<typeof vi.spyOn>;
/** Seat A's own room, which is not the shared one. */
let sessionA: Session;
let nextId = 0;

const now = () => new Date().toISOString();

function list(...lines: string[]): void {
  fs.rmSync(path.dirname(LIST), { recursive: true, force: true });
  fs.mkdirSync(path.dirname(LIST), { recursive: true });
  fs.writeFileSync(LIST, lines.join('\n'));
}

async function addSeat(seat: string): Promise<void> {
  await createAgentGroup({
    id: seat,
    name: `Seat ${seat}`,
    folder: `seat-${seat}`,
    agent_provider: null,
    created_at: now(),
  });
  await addRoom(`room-${seat}`, ROOM, `bot-${seat}`);
  await wire(seat, `room-${seat}`);
}

async function addRoom(id: string, platformId: string, instance: string): Promise<void> {
  await createMessagingGroup({
    id,
    channel_type: 'chat',
    platform_id: platformId,
    instance,
    name: id,
    is_group: 1,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
}

async function wire(seat: string, room: string): Promise<void> {
  await createMessagingGroupAgent({
    id: `${seat}-in-${room}`,
    messaging_group_id: room,
    agent_group_id: seat,
    engage_mode: 'mention',
    engage_pattern: '\\ballseats\\b',
    sender_scope: 'all',
    ignored_message_policy: 'drop',
    session_mode: 'shared',
    priority: 0,
    created_at: now(),
  });
}

function row(text: string, over: Partial<OutboundMessage> = {}): OutboundMessage {
  return {
    id: `msg-${nextId++}`,
    kind: 'chat',
    channelType: 'chat',
    platformId: ROOM,
    threadId: null,
    content: JSON.stringify({ text }),
    inReplyTo: null,
    ...over,
  };
}

const post = (from: Session, text = WORD_POST) => fanSeatPost(row(text), from);

/** A person's post, received by each seat's bot. */
async function personPosts(text: string, threadId = ROOM, isMention = false): Promise<void> {
  const id = `person-${nextId++}`;
  for (const seat of SEATS) {
    const content = JSON.stringify({ text, sender: 'Owner', senderId: 'chat:owner' });
    const message = { id, kind: 'chat' as const, content, timestamp: now(), isMention };
    await routeInbound({ channelType: 'chat', instance: `bot-${seat}`, platformId: ROOM, threadId, message });
  }
}

/** The seats woken since the last look. */
function woken(): string[] {
  const seats = wake.mock.calls.map(([session]) => session.agent_group_id);
  wake.mockClear();
  return seats.sort();
}

/** Why word posts woke nobody since the last look. */
function reasons(): unknown[] {
  const calls = info.mock.calls as Array<[string, { reason?: string }]>;
  const found = calls.filter(([message]) => message === WOKE_NOBODY).map(([, fields]) => fields.reason);
  info.mockClear();
  return found;
}

async function sessionOf(seat: string, threadId = ROOM): Promise<Session> {
  return (await getSessionsByAgentGroup(seat)).find((s) => s.thread_id === threadId)!;
}

type Row = { id: string; channel_type: string; thread_id: string; source_session_id: string; content: string };

/** The session's rows, without the echoes of what its sibling sessions got. */
function inbox(session: Session): Row[] {
  const db = new Database(inboundDbPath(session.agent_group_id, session.id), { readonly: true });
  try {
    return db.prepare("SELECT * FROM messages_in WHERE channel_type != 'session-echo' ORDER BY seq").all() as Row[];
  } finally {
    db.close();
  }
}

const texts = (session: Session) => inbox(session).map(({ content }) => JSON.parse(content).text);

beforeEach(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  await runMigrations(await initTestDb());
  resetBroadcastCounts();
  wake.mockReset().mockResolvedValue(true);
  deliver.mockReset().mockResolvedValue('platform-id');
  setDeliveryAdapter({ deliver });
  info = vi.spyOn(log, 'info');
  warn = vi.spyOn(log, 'warn');

  for (const seat of SEATS) {
    registerChannelAdapter(`bot-${seat}`, {
      factory: () => ({
        name: `bot-${seat}`,
        channelType: 'chat',
        instance: `bot-${seat}`,
        supportsThreads: true,
        setup: async () => {},
        teardown: async () => {},
        isConnected: () => true,
        deliver: async () => undefined,
      }),
    });
    await addSeat(seat);
  }
  await initChannelAdapters(() => ({
    onInbound: () => {},
    onInboundEvent: () => {},
    onMetadata: () => {},
    onAction: () => {},
  }));
  list('# never the Scout', 'A # the PM', 'B', 'C');
  await addRoom('own-A', 'chat:own-A', 'bot-A');
  sessionA = (await resolveSession('A', 'own-A', null, 'shared')).session;
});

afterEach(async () => {
  vi.useRealTimers();
  info.mockRestore();
  warn.mockRestore();
  await teardownChannelAdapters();
  await closeDb();
});

describe('who wakes', () => {
  it('wakes each other listed seat once, and neither the poster nor an unlisted seat', async () => {
    await wire('C', 'room-D'); // reached through a second bot too
    await post(sessionA, '  AllSeats: the plan is up');
    expect(woken()).toEqual(['B', 'C']);
    expect(warn).not.toHaveBeenCalled(); // no second try at C
  });

  it('skips a listed seat the word cannot wake there, and wakes the others', async () => {
    await updateMessagingGroupAgent('B-in-room-B', { engage_pattern: null });
    await addRoom('elsewhere', 'chat:elsewhere', 'bot-B');
    await wire('B', 'elsewhere');
    await post(sessionA);
    expect(woken()).toEqual(['C']);
    expect(info).toHaveBeenCalledWith('Seat broadcast', expect.objectContaining({ woken: ['C'] }));
  });

  it("skips a listed seat whose bot is not running, as a person's post would not reach it", async () => {
    await addSeat('E');
    list('A', 'B', 'E');
    await post(sessionA);
    expect(woken()).toEqual(['B']);
  });

  it('wakes nobody for a post in a thread outside the room', async () => {
    await fanSeatPost(row(WORD_POST, { threadId: 'chat:room2:thread' }), sessionA);
    expect(woken()).toEqual([]);
    expect(reasons()).toEqual(['its thread is not in the room']);
  });

  it('wakes nobody for a seat that is not on the list', async () => {
    const { session } = await resolveSession('D', 'room-D', ROOM, 'per-thread');
    await post(session);
    expect(woken()).toEqual([]);
    expect(reasons()).toEqual(['the seat is not on the list']);
  });

  it.each(['the plan is up', 'you wrote "allseats: the plan is up"', '/clear allseats', 'allseatsish'])(
    'wakes nobody, and logs nothing, when the post does not start with the word: %s',
    async (text) => {
      await post(sessionA, text);
      expect(woken()).toEqual([]);
      expect(reasons()).toEqual([]);
    },
  );

  it.each([
    ['an edit', { content: { text: WORD_POST, operation: 'edit', messageId: 'x' } }],
    ['a reaction', { content: { operation: 'reaction', emoji: 'allseats', messageId: 'x' } }],
    ['a file caption', { content: { text: WORD_POST, files: ['plan.md'] } }],
    ['a card', { content: { type: 'ask_question', question: WORD_POST } }],
    ['a failure notice', { content: { text: WORD_POST, failureNotice: true } }],
    ['text that is not a string', { content: { text: [WORD_POST] } }],
    ['another kind', { kind: 'chat-sdk', content: { text: WORD_POST } }],
  ])('wakes nobody for %s', async (_what, { content, ...over }: { kind?: string; content: unknown }) => {
    await fanSeatPost(row('', { ...over, content: JSON.stringify(content) }), sessionA);
    expect(woken()).toEqual([]);
  });
});

describe('what the woken seat gets', () => {
  it("the seat's name and full text, in the session a person's channel-level post reaches", async () => {
    await personPosts('allseats: morning');
    const session = await sessionOf('B');
    // From a session that never heard from the room, so the post has no thread.
    await post(sessionA);

    expect(texts(session)).toEqual(['allseats: morning', WORD_POST]);
    const got = inbox(session)[1];
    expect(got).toMatchObject({ channel_type: 'chat', thread_id: ROOM, source_session_id: sessionA.id });
    expect(JSON.parse(got.content)).toEqual({ text: WORD_POST, sender: 'Seat A' });
  });

  it("a post in a thread lands in that thread's session", async () => {
    await personPosts('allseats: morning', `${ROOM}:thread`);
    await fanSeatPost(row(WORD_POST, { threadId: `${ROOM}:thread` }), sessionA);
    expect(texts(await sessionOf('B', `${ROOM}:thread`))).toEqual(['allseats: morning', WORD_POST]);
  });
});

describe('the list file', () => {
  it.each([
    ['missing', () => fs.rmSync(LIST)],
    ['empty', () => list()],
    ['unreadable', () => (fs.rmSync(LIST), fs.mkdirSync(LIST))],
  ])('%s: no seat wakes anyone, a person still does, and a new list counts at once', async (_state, change) => {
    change();
    await post(sessionA);
    expect(woken()).toEqual([]);
    expect(reasons()).toEqual(['the seat is not on the list']);

    await personPosts(WORD_POST);
    expect(woken()).toEqual(SEATS);

    list('A', 'B');
    await post(sessionA);
    expect(woken()).toEqual(['B']);
  });
});

describe('the loop rule', () => {
  const LOOP = 'a broadcast woke the run that wrote it';
  let sessionB: Session;

  beforeEach(async () => {
    await post(sessionA);
    sessionB = await sessionOf('B');
    expect(woken()).toEqual(['B', 'C']);
  });

  it('a run woken by a broadcast wakes nobody, twice over, chatter and an answered question included', async () => {
    const extra = { timestamp: now(), platformId: ROOM, channelType: 'chat', threadId: ROOM, content: '{"text":"hm"}' };
    await writeSessionMessage('B', sessionB.id, { ...extra, id: 'chatter', kind: 'chat', trigger: false });
    await withMailboxSession('B', sessionB.id, (mailbox) =>
      mailbox.insertMessage({ ...extra, id: 'answer', kind: 'system', processAfter: null, recurrence: null }),
    );
    await post(sessionB);
    await post(sessionB);
    expect(woken()).toEqual([]);
    expect(reasons()).toEqual([LOOP, LOOP]);
  });

  it("works again after a person's post there", async () => {
    await personPosts('and you?', ROOM, true);
    woken();
    await post(sessionB);
    expect(woken()).toEqual(['A', 'C']);
  });

  /** A direct message from seat A, as agent-to-agent delivery writes it. */
  const directMessage = () =>
    writeSessionMessage('B', sessionB.id, {
      id: 'dm',
      kind: 'chat',
      timestamp: now(),
      platformId: 'A',
      channelType: 'agent',
      content: JSON.stringify({ text: 'tell the others' }),
      sourceSessionId: sessionA.id,
    });

  it("works in a run woken by another seat's direct message", async () => {
    await directMessage();
    await post(sessionB);
    expect(woken()).toEqual(['A', 'C']);
  });

  it('a target that gives up on a broadcast says nothing in the room; a direct message gets its notice', async () => {
    await directMessage();
    const [broadcast, dm] = await withMailboxSession('B', sessionB.id, (mailbox) =>
      inbox(sessionB).map(({ id }) => mailbox.getMessageForRetry(id, 'pending') as MessageRetry),
    );
    await tellSenders(sessionB, 'Seat B', [broadcast]);
    expect(deliver).not.toHaveBeenCalled();
    expect(texts(sessionA)).toEqual([]);
    await tellSenders(sessionB, 'Seat B', [dm]);
    expect(texts(sessionA)).toEqual([expect.stringContaining('was not processed')]);
  });
});

describe('the hourly limit', () => {
  const OVER = 'the seat is over its hourly limit';

  it('four an hour from the first, across sessions, then one note; another seat has its own four', async () => {
    const start = Date.parse('2026-01-05T15:00:30Z');
    vi.useFakeTimers({ toFake: ['Date'], now: start });
    const { session: other } = await resolveSession('A', 'room-A', ROOM, 'per-thread');
    for (let i = 0; i < 4; i++) {
      vi.setSystemTime(start + i * 60_000);
      await post(i % 2 ? other : sessionA);
      expect(woken()).toEqual(['B', 'C']);
    }
    await post(sessionA);
    await post(sessionA);
    expect(reasons()).toEqual([OVER, OVER]);
    expect(woken()).toEqual(['A']); // the note
    // The reset, 11:00:30, as the minute from which a post is sure to go out.
    expect(texts(sessionA)).toEqual([expect.stringContaining('at 2026-01-05 11:01 (America/New_York)')]);

    const { session: sessionC } = await resolveSession('C', 'room-C', 'chat:room:c', 'per-thread');
    await post(sessionC);
    expect(woken()).toEqual(['A', 'B']);

    vi.setSystemTime(start + 3_600_000 - 1);
    await post(sessionA);
    expect(woken()).toEqual([]);
    vi.setSystemTime(start + 3_600_000);
    await post(sessionA);
    expect(woken()).toEqual(['B', 'C']);
  });

  it('posts in flight together cannot pass it', async () => {
    await Promise.all(Array.from({ length: BROADCASTS_PER_HOUR + 1 }, () => post(sessionA)));
    expect(reasons()).toEqual([OVER]);
  });

  it('a post that wakes nobody does not count', async () => {
    list('A');
    for (let i = 0; i < BROADCASTS_PER_HOUR; i++) await post(sessionA);
    expect(new Set(reasons())).toEqual(new Set(['no other listed seat in the room woke']));
    list('A', 'B');
    await post(sessionA);
    expect(woken()).toEqual(['B']);
  });
});

describe('failures and retries', () => {
  it('one failed seat does not stop the others, and a retry wakes only the seat that is left', async () => {
    const msg = row(WORD_POST);
    vi.mocked(writeSessionMessage).mockRejectedValueOnce(new Error('disk full'));
    await fanSeatPost(msg, sessionA);
    expect(woken()).toEqual(['C']);
    expect(warn).toHaveBeenCalledWith(
      'Seat broadcast did not reach a seat',
      expect.objectContaining({ seat: 'A', target: 'B' }),
    );

    await fanSeatPost(msg, sessionA);
    expect(woken()).toEqual(['B']);
    expect(info).toHaveBeenCalledWith('Seat broadcast', expect.objectContaining({ woken: ['B'] }));

    await fanSeatPost(msg, sessionA);
    expect(woken()).toEqual([]);
    expect(reasons()).toEqual(['a retry, and no more seats woke']);

    // The three tries counted once.
    for (let i = 1; i < BROADCASTS_PER_HOUR; i++) await post(sessionA);
    expect(reasons()).toEqual([]);
  });

  it('a retry after a restart wakes nobody again, and the same message id in another session is another post', async () => {
    const msg = row(WORD_POST);
    await fanSeatPost(msg, sessionA);
    resetBroadcastCounts();
    woken();
    await fanSeatPost(msg, sessionA);
    expect(woken()).toEqual([]);

    const { session: other } = await resolveSession('A', 'room-A', ROOM, 'per-thread');
    await fanSeatPost(msg, other);
    expect(woken()).toEqual(['B', 'C']);
  });

  it('a fan that fails outright is logged, never thrown', async () => {
    const error = vi.spyOn(log, 'error').mockImplementation(() => {});
    vi.mocked(withExistingMailboxSession).mockRejectedValueOnce(new Error('mailbox gone'));
    await post(sessionA);
    expect(error).toHaveBeenCalledWith('Seat broadcast failed', expect.objectContaining({ seat: 'A' }));
    error.mockRestore();
  });

  it("a delivered post fans, and a wake that hangs holds neither the other seats nor the seat's next post", async () => {
    wake.mockReturnValueOnce(new Promise(() => {}));
    const { session } = await resolveSession('A', 'room-A', ROOM, 'per-thread');
    for (const [id, text] of [
      ['out-1', WORD_POST],
      ['out-2', 'and one more thing'],
    ]) {
      const address = { platformId: ROOM, channelType: 'chat', threadId: ROOM };
      await writeOutboundDirect('A', session.id, { id, kind: 'chat', ...address, content: JSON.stringify({ text }) });
    }
    await deliverSessionMessages(session);
    expect(deliver).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(wake).toHaveBeenCalledTimes(2));
    expect(woken()).toEqual(['B', 'C']);
  });
});

it('a scheduled run never broadcasts; the same text from a room session does', async () => {
  const { session: task } = await resolveTaskSession('A', 'nightly');
  await post(task);
  expect(woken()).toEqual([]);
  expect(reasons()).toEqual(['a scheduled run wrote it']);
  await post(sessionA);
  expect(woken()).toEqual(['B', 'C']);
});

it('the host loads the module', () => {
  const barrel = fs.readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
  expect(barrel).toContain("import './seat-broadcast/index.js';");
});
