/**
 * The ack invariant (docs/db-session.md, processing_ack): a messages_in row is
 * acked only after the turn that carried it produced a result or a terminal
 * failure status. A provider failure in a turn that sent nothing leaves the
 * row claimed for the host's stuck-row retry. Read from processing_ack, since
 * getPendingMessages hides claimed rows whatever their status.
 */
import { afterEach, beforeEach, expect, it } from 'bun:test';

import { writeMessageOut } from './db/messages-out.js';
import { closeSessionDb, getInboundDb, getOutboundDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import { runPollLoop } from './poll-loop.js';
import type { AgentProvider, ProviderEvent } from './providers/types.js';

const CONTRACT = { textDelivery: 'mid-turn-complete', commands: { formatting: 'xml' } } as const;

function insertMessage(id: string, text = id): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in
       (id, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content)
       VALUES (?, 'chat', ?, 'pending', 1, 'channel-1', 'slack', 'thread-1', ?)`,
    )
    .run(id, new Date().toISOString(), JSON.stringify({ text }));
}

function ackStatus(id: string): string | undefined {
  const row = getOutboundDb().prepare('SELECT status FROM processing_ack WHERE message_id = ?').get(id) as
    | { status: string }
    | undefined;
  return row?.status;
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2500;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for provider progress');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Run the loop over one query whose events the test scripts; stops after the first failed exchange. */
async function runLoop(events: (pushes: string[]) => AsyncGenerator<ProviderEvent>): Promise<void> {
  const controller = new AbortController();
  const pushes: string[] = [];
  const provider: AgentProvider = {
    registerMemorySessionHook: () => {},
    isSessionInvalid: () => false,
    onExchangeComplete: (exchange) => {
      if (exchange.status === 'error') controller.abort();
    },
    query: () => ({
      events: events(pushes),
      push: (prompt) => pushes.push(prompt),
      end: () => {},
      abort: () => {},
    }),
  };
  await runPollLoop({
    provider,
    providerContract: CONTRACT,
    providerName: 'mock',
    cwd: '/workspace/agent',
    signal: controller.signal,
  });
}

beforeEach(() => {
  initTestSessionDb();
  getInboundDb().exec(
    `INSERT INTO destinations (name, display_name, type, channel_type, platform_id)
     VALUES ('main', 'Main', 'channel', 'slack', 'channel-1')`,
  );
  insertMessage('request-a');
});
afterEach(() => closeSessionDb());

it('acks each turn at its own result and leaves a follow-up claimed when the provider throws before it sends', async () => {
  await runLoop(async function* (pushes) {
    yield { type: 'text', text: '<message to="main">Answered A</message>' };
    yield { type: 'result', text: '' };
    insertMessage('request-b');
    await waitFor(() => pushes.length === 1);
    yield { type: 'text', text: '<message to="main">Answered B</message>' };
    yield { type: 'result', text: '' };
    insertMessage('request-c');
    await waitFor(() => pushes.length === 2);
    throw new Error('SDK crashed mid-turn');
  });
  expect(['request-a', 'request-b', 'request-c'].map(ackStatus)).toEqual(['completed', 'completed', 'processing']);
});

it('leaves a rate-limited turn that sent nothing claimed', async () => {
  await runLoop(async function* () {
    yield { type: 'result', text: null, isError: true, error: 'API Error: 429 rate_limit_error' };
  });
  expect(ackStatus('request-a')).toBe('processing');
});

it('acks a failed turn that already sent a message, so nothing it said is said twice', async () => {
  await runLoop(async function* () {
    yield { type: 'text', text: '<message to="main">Partial answer</message>' };
    yield { type: 'result', text: null, isError: true, error: 'API Error: 529 overloaded_error' };
  });
  expect(ackStatus('request-a')).toBe('completed');
});

it('acks a failed turn whose only send was a card', async () => {
  await runLoop(async function* () {
    // What ask_user_question or send_card writes mid-turn: a chat-sdk row, no chat row.
    await writeMessageOut({
      id: 'card-1',
      kind: 'chat-sdk',
      platform_id: 'channel-1',
      channel_type: 'slack',
      thread_id: 'thread-1',
      content: JSON.stringify({ type: 'ask_question', questionId: 'card-1', question: 'Which?', options: [] }),
    });
    throw new Error('SDK crashed mid-turn');
  });
  expect(ackStatus('request-a')).toBe('completed');
});

it('acks a turn cancelled by a slash command, as before', async () => {
  const controller = new AbortController();
  let release: () => void = () => {};
  const aborted = new Promise<void>((resolve) => {
    release = resolve;
  });
  const provider: AgentProvider = {
    registerMemorySessionHook: () => {},
    isSessionInvalid: () => false,
    query: () => ({
      // Ends with no result once aborted, as the Claude provider's stream does.
      events: (async function* (): AsyncGenerator<ProviderEvent> {
        insertMessage('clear-command', '/clear');
        await aborted;
      })(),
      push: () => {},
      end: () => {},
      abort: release,
    }),
  };
  const loop = runPollLoop({
    provider,
    providerContract: CONTRACT,
    providerName: 'mock',
    cwd: '/workspace/agent',
    signal: controller.signal,
  });
  try {
    await waitFor(() => ackStatus('clear-command') === 'completed');
  } finally {
    controller.abort();
    await loop;
  }
  expect(ackStatus('request-a')).toBe('completed');
});
