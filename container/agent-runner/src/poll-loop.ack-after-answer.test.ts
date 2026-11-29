/**
 * The ack invariant (docs/db-session.md, processing_ack): a messages_in row is
 * acked only after the turn that carried it produced a result or a terminal
 * failure status. A provider failure in a turn that sent nothing leaves the
 * row claimed for the host's stuck-row retry. Read from processing_ack, since
 * getPendingMessages hides claimed rows whatever their status.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test';

import { getUndeliveredMessages, writeMessageOut } from './db/messages-out.js';
import { getAgentMailbox } from './mailbox/index.js';
import { closeSessionDb, getInboundDb, getOutboundDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import { processQuery, runPollLoop } from './poll-loop.js';
import type { AgentProvider, AgentQuery, ProviderEvent } from './providers/types.js';

const CONTRACT = { textDelivery: 'mid-turn-complete', commands: { formatting: 'xml' } } as const;
const NOTICE = 'The agent run failed. Check the logs for details.';

function insertMessage(id: string, text = id, kind = 'chat'): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in
       (id, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content)
       VALUES (?, ?, ?, 'pending', 1, 'channel-1', 'slack', 'thread-1', ?)`,
    )
    .run(id, kind, new Date().toISOString(), JSON.stringify({ text, prompt: text }));
}

function ack(id: string): { status: string; status_changed: string } | undefined {
  return getOutboundDb().prepare('SELECT status, status_changed FROM processing_ack WHERE message_id = ?').get(id) as
    | { status: string; status_changed: string }
    | undefined;
}

function ackStatus(id: string): string | undefined {
  return ack(id)?.status;
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2500;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for provider progress');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * Run the loop over one query whose events the test scripts. It stops after
 * the first failed exchange, or once `until` holds when the stream ends quietly.
 */
async function runLoop(
  events: (pushes: string[]) => AsyncGenerator<ProviderEvent>,
  until?: () => boolean,
): Promise<void> {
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
  const loop = runPollLoop({
    provider,
    providerContract: CONTRACT,
    providerName: 'mock',
    cwd: '/workspace/agent',
    signal: controller.signal,
  });
  if (until) {
    try {
      await waitFor(until);
    } finally {
      controller.abort();
    }
  }
  await loop;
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

it('acks each turn at its own result and leaves turns the provider abandoned before sending claimed', async () => {
  await runLoop(async function* (pushes) {
    insertMessage('request-b');
    await waitFor(() => pushes.length === 1); // queued behind A
    yield { type: 'text', text: '<message to="main">Answered A</message>' };
    yield { type: 'result', text: '' };
    yield { type: 'text', text: '<message to="main">Answered B</message>' };
    yield { type: 'result', text: '' };
    insertMessage('request-c');
    await waitFor(() => pushes.length === 2); // answered next, nothing queued
    insertMessage('request-d');
    await waitFor(() => pushes.length === 3); // queued behind C
    throw new Error('SDK crashed mid-turn');
  });
  // D never started: unclaimed, it is pending for the loop's next batch.
  expect(['request-a', 'request-b', 'request-c', 'request-d'].map(ackStatus)).toEqual([
    'completed',
    'completed',
    'processing',
    undefined,
  ]);
});

it('leaves a rate-limited turn that sent nothing claimed', async () => {
  await runLoop(async function* () {
    yield { type: 'result', text: null, isError: true, error: 'API Error: 429 rate_limit_error' };
  });
  expect(ackStatus('request-a')).toBe('processing');
});

it('leaves a rate-limited task run claimed, though its run log is written', async () => {
  getInboundDb().exec('DELETE FROM messages_in');
  insertMessage('task-a', 'nightly', 'task');
  await runLoop(async function* () {
    yield { type: 'result', text: null, isError: true, error: 'API Error: 429 rate_limit_error' };
  });
  expect(getUndeliveredMessages().map((row) => row.kind)).toEqual(['task_log']);
  expect(ackStatus('task-a')).toBe('processing');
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

it('acks a turn that answered before its stream closed with no result', async () => {
  let closed = false;
  await runLoop(
    async function* () {
      yield { type: 'text', text: '<message to="main">Answered A</message>' };
      closed = true;
    },
    () => closed && ackStatus('request-a') === 'completed',
  );
  expect(ackStatus('request-a')).toBe('completed');
});

it('leaves a turn whose stream closed with no result and no send claimed', async () => {
  let closed = false;
  await runLoop(
    async function* () {
      closed = true;
    },
    () => closed,
  );
  expect(ackStatus('request-a')).toBe('processing');
});

it('claims a follow-up queued behind a silent turn only when its own turn starts', async () => {
  // The host kills a container whose claim is older than 60 s with no heartbeat
  // after it, and otherwise 30 minutes after the heartbeat, which only SDK events move.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ack-heartbeat-'));
  const heartbeat = path.join(dir, '.heartbeat');
  process.env.NANOCLAW_HEARTBEAT_PATH = heartbeat;
  let seen: [string | undefined, boolean, number] | undefined;
  try {
    await runLoop(async function* (pushes) {
      yield { type: 'text', text: 'Calling a slow tool' }; // A's last event before the tool runs
      const before = fs.statSync(heartbeat).mtimeMs;
      insertMessage('request-b');
      await waitFor(() => pushes.length === 1);
      await new Promise((resolve) => setTimeout(resolve, 1100)); // two more poller ticks
      seen = [ackStatus('request-b'), fs.statSync(heartbeat).mtimeMs !== before, pushes.length];
      throw new Error('stop');
    });
  } finally {
    delete process.env.NANOCLAW_HEARTBEAT_PATH;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  expect(seen).toEqual([undefined, false, 1]);
});

it('acks a turn cancelled by a slash command, and the turns queued behind it, as before', async () => {
  const controller = new AbortController();
  const pushes: string[] = [];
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
        insertMessage('request-b');
        await waitFor(() => pushes.length === 1);
        insertMessage('clear-command', '/clear');
        await aborted;
      })(),
      push: (prompt) => pushes.push(prompt),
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
  expect(['request-a', 'request-b'].map(ackStatus)).toEqual(['completed', 'completed']);
});

it('keeps the provider error and its notice when the outbound read fails', async () => {
  const failure = new Error('SDK crashed mid-turn');
  const read = spyOn(getAgentMailbox().operations, 'getUndeliveredMessages');
  const query: AgentQuery = {
    events: (async function* (): AsyncGenerator<ProviderEvent> {
      read.mockImplementation(() => {
        throw new Error('outbound read failed');
      });
      throw failure;
    })(),
    push: () => {},
    end: () => {},
    abort: () => {},
  };
  const routing = {
    platformId: 'channel-1',
    channelType: 'slack',
    threadId: 'thread-1',
    inReplyTo: 'request-a',
    taskRun: false,
  };
  try {
    await expect(processQuery(query, routing, ['request-a'], 'mock', undefined, 'prompt', undefined)).rejects.toBe(
      failure,
    );
  } finally {
    read.mockRestore();
  }
  expect(getUndeliveredMessages().map((row) => JSON.parse(row.content).text)).toEqual([NOTICE]);
});
