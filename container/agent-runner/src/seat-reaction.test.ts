/**
 * Another agent's reaction to a message between the two. The host writes it without a wake
 * (src/modules/agent-to-agent/reaction.ts); here it renders as one line and never routes a reply.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { getPendingMessages } from './db/messages-in.js';
import { buildSystemPromptAddendum } from './destinations.js';
import { extractRouting, formatMessages } from './formatter.js';
import { closeSessionDb, getInboundDb, getOutboundDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import { runPollLoop } from './poll-loop.js';
import { MockProvider } from './providers/mock.js';
import { TIMEZONE, formatLocalTime } from './timezone.js';

const AT = '2026-12-21T17:14:00.000Z';

beforeEach(() => {
  initTestSessionDb();
  getInboundDb()
    .prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('architect', 'Architect', 'agent', NULL, NULL, 'ag-architect')`,
    )
    .run();
});

afterEach(() => {
  closeSessionDb();
});

function insertRow(
  id: string,
  seq: number,
  row: { kind?: string; trigger?: 0 | 1; status?: string; channelType: string; platformId: string; content: object },
): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, "trigger", channel_type, platform_id, content)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      seq,
      row.kind ?? 'chat',
      AT,
      row.status ?? 'pending',
      row.trigger ?? 1,
      row.channelType,
      row.platformId,
      JSON.stringify(row.content),
    );
}

const ARCHITECT = { channelType: 'agent', platformId: 'ag-architect' };

function insertReaction(messageId: string): void {
  insertRow('a2a-reaction', 900, {
    ...ARCHITECT,
    trigger: 0,
    content: { operation: 'reaction', messageId, emoji: 'white_check_mark' },
  });
}

/** The prompt for the pending rows, without its timezone header. */
function rendered(): string {
  return formatMessages(getPendingMessages()).split('\n').slice(1).join('\n');
}

const line = (to: string) =>
  `<reaction from="architect" emoji="white_check_mark" to="${to}" time="${formatLocalTime(AT, TIMEZONE)}"/>`;

describe('the line for a reaction', () => {
  it('numbers a message this agent sent', () => {
    getOutboundDb()
      .prepare(`INSERT INTO messages_out (id, seq, timestamp, kind, content) VALUES ('msg-mine', 411, ?, 'chat', '{}')`)
      .run(AT);
    getInboundDb()
      .prepare(
        `INSERT INTO delivered (message_out_id, platform_message_id, status, delivered_at)
         VALUES ('msg-mine', 'a2a-sent', 'delivered', ?)`,
      )
      .run(AT);
    insertReaction('a2a-sent');
    expect(rendered()).toBe(line('411'));
  });

  it('numbers a message this agent received', () => {
    insertRow('a2a-received', 412, { ...ARCHITECT, status: 'completed', content: { text: 'hello' } });
    insertReaction('a2a-received');
    expect(rendered()).toBe(line('412'));
  });

  it('says unknown when neither matches', () => {
    insertReaction('msg-held');
    expect(rendered()).toBe(line('unknown'));
  });
});

describe('reply routing', () => {
  const CHANNEL = { channelType: 'discord', platformId: 'chan-1' };

  it('answers the channel message that woke a batch opened by a reaction', () => {
    insertReaction('a2a-sent');
    insertRow('m1', 902, { ...CHANNEL, content: { sender: 'Alice', text: 'hi' } });
    expect(extractRouting(getPendingMessages())).toMatchObject({ ...CHANNEL, inReplyTo: 'm1' });
  });

  it('keeps a task run a task run', () => {
    insertReaction('a2a-sent');
    insertRow('t1', 902, { ...CHANNEL, kind: 'task', content: { prompt: 'daily digest' } });
    expect(extractRouting(getPendingMessages()).taskRun).toBe(true);
  });
});

it('starts no turn on its own', async () => {
  insertReaction('a2a-sent');
  let turns = 0;
  const provider = new MockProvider({}, () => `${++turns}`);
  const signal = AbortSignal.timeout(300);

  await runPollLoop({ provider, providerName: 'mock', cwd: '/tmp', signal });

  expect(turns).toBe(0);
  expect(getPendingMessages().map((m) => m.id)).toEqual(['a2a-reaction']);
});

it.each([
  ['chat', { kind: 'chat' } as const],
  ['task', { kind: 'task', taskId: 'weekly-report' } as const],
])('the system prompt explains the line in %s mode', (_label, mode) => {
  expect(buildSystemPromptAddendum('Casa', mode)).toContain('- `<reaction>` — ');
});
