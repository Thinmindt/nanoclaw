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
import { GENERIC_FAILURE_NOTICE } from './formatter.js';
import { getAgentMailbox } from './mailbox/index.js';
import { closeSessionDb, getInboundDb, getOutboundDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import { processQuery, runPollLoop } from './poll-loop.js';
import type { AgentProvider, AgentQuery, ProviderEvent } from './providers/types.js';

const CONTRACT = { textDelivery: 'mid-turn-complete', commands: { formatting: 'xml' } } as const;
const NOTICE = GENERIC_FAILURE_NOTICE;

function insertMessage(id: string, text = id, kind = 'chat'): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in
       (id, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content)
       VALUES (?, ?, ?, 'pending', 1, 'channel-1', 'slack', 'thread-1', ?)`,
    )
    .run(id, kind, new Date().toISOString(), JSON.stringify({ text, prompt: text }));
}

function ackStatus(id: string): string | undefined {
  const row = getOutboundDb().prepare('SELECT status FROM processing_ack WHERE message_id = ?').get(id) as
    | { status: string }
    | undefined;
  return row?.status;
}

/** The runner's "left claimed" log lines while `run` runs. */
async function leftClaimedLines(run: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const spy = spyOn(console, 'error').mockImplementation((line: string) => lines.push(line));
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return lines.filter((line) => line.includes('left claimed'));
}

// A monotonic clock, so a step in the wall clock cannot end a wait early.
async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = performance.now() + 2500;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error('Timed out waiting for provider progress');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * Run the loop over one query whose events the test scripts. It stops after
 * the first failed exchange, or once `until` holds when the stream ends quietly.
 */
async function runLoop(
  events: (pushes: string[], opening: string) => AsyncGenerator<ProviderEvent>,
  until?: () => boolean,
  steersRunningTurn = false,
): Promise<void> {
  const controller = new AbortController();
  const pushes: string[] = [];
  const provider: AgentProvider = {
    registerMemorySessionHook: () => {},
    isSessionInvalid: () => false,
    onExchangeComplete: (exchange) => {
      if (exchange.status === 'error') controller.abort();
    },
    query: ({ prompt }) => ({
      events: events(pushes, prompt),
      push: (prompt) => pushes.push(prompt),
      steersRunningTurn,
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

it('gives a context row to the turn it opens with, and not again to a follow-up', async () => {
  getInboundDb().exec(
    `INSERT INTO messages_in (id, kind, timestamp, status, trigger, content)
     VALUES ('context', 'chat', '2026-12-21T17:14:00.000Z', 'pending', 0, '{"text":"overheard"}')`,
  );
  let prompts: string[] = [];
  await runLoop(
    async function* (pushes, opening) {
      insertMessage('request-b');
      await waitFor(() => pushes.length === 1);
      prompts = [opening, ...pushes];
      yield { type: 'result', text: '' };
    },
    () => prompts.length > 0,
  );
  expect(prompts.map((prompt) => prompt.includes('overheard'))).toEqual([true, false]);
});

it('leaves a rate-limited turn that sent nothing claimed, and logs it', async () => {
  const logged = await leftClaimedLines(() =>
    runLoop(async function* () {
      yield { type: 'result', text: null, isError: true, error: 'API Error: 429 rate_limit_error' };
    }),
  );
  expect(ackStatus('request-a')).toBe('processing');
  expect(logged).toHaveLength(1);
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
    () => closed,
  );
  expect(ackStatus('request-a')).toBe('completed');
});

it('logs nothing left claimed when the stream throws after its turn answered', async () => {
  const logged = await leftClaimedLines(() =>
    runLoop(async function* () {
      yield { type: 'text', text: '<message to="main">Answered A</message>' };
      yield { type: 'result', text: '' };
      throw new Error('SDK crashed after answering');
    }),
  );
  expect(logged).toEqual([]);
});

it('logs nothing left claimed when a wrap-nudge retry fails, since a retry claims no rows', async () => {
  const logged = await leftClaimedLines(() =>
    runLoop(async function* () {
      yield { type: 'result', text: 'Answered A without wrapping' };
      yield { type: 'result', text: null, isError: true, error: 'API Error: 429 rate_limit_error' };
    }),
  );
  expect(logged).toEqual([]);
});

it('claims an idle follow-up before pushing it, so a failed claim pushes nothing', async () => {
  const mark = spyOn(getAgentMailbox().operations, 'markMessages');
  let pushed = 0;
  try {
    await runLoop(async function* (pushes) {
      yield { type: 'result', text: '' }; // A answers; the query is idle
      mark.mockImplementationOnce(() => {
        throw new Error('database is locked');
      });
      insertMessage('request-b');
      await waitFor(() => ackStatus('request-b') === 'processing');
      pushed = pushes.length;
      throw new Error('stop');
    });
  } finally {
    mark.mockRestore();
  }
  expect(pushed).toBe(1);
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
  // The host kills a container whose claim is older than 60 s with no SDK event after it.
  const seen: Array<[string | undefined, number]> = [];
  await runLoop(async function* (pushes) {
    yield { type: 'text', text: 'Calling a slow tool' }; // A's last event before the tool runs
    insertMessage('request-b');
    await waitFor(() => pushes.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 1100)); // two more poller ticks
    seen.push([ackStatus('request-b'), pushes.length]);
    yield { type: 'result', text: '' }; // A answers; B's turn starts
    await new Promise((resolve) => setTimeout(resolve, 600)); // another poller tick
    seen.push([ackStatus('request-b'), pushes.length]);
    throw new Error('stop');
  });
  expect(seen).toEqual([
    [undefined, 1],
    ['processing', 1],
  ]);
});

it('holds a follow-up on a steering provider until the running turn answers, then gives it a turn of its own', async () => {
  // Pushed mid-turn, Codex would fold B into A's turn: one result, and B claimed with none to come.
  const pushed: number[] = [];
  await runLoop(
    async function* (pushes) {
      insertMessage('request-b');
      await new Promise((resolve) => setTimeout(resolve, 1100)); // two poller ticks
      pushed.push(pushes.length);
      yield { type: 'text', text: '<message to="main">Answered A</message>' };
      yield { type: 'result', text: '' };
      await waitFor(() => pushes.length === 1); // B's own turn
      yield { type: 'text', text: '<message to="main">Answered B</message>' };
      yield { type: 'result', text: '' };
      pushed.push(pushes.length);
    },
    () => pushed.length === 2,
    true,
  );
  expect([pushed, ackStatus('request-a'), ackStatus('request-b')]).toEqual([[0, 1], 'completed', 'completed']);
});

it('lets a follow-up task finish its script before the next batch reads its row', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ack-script-'));
  const runs = path.join(dir, 'runs');
  const controller = new AbortController();
  const provider: AgentProvider = {
    registerMemorySessionHook: () => {},
    isSessionInvalid: () => false,
    query: () => ({
      events: (async function* (): AsyncGenerator<ProviderEvent> {
        yield { type: 'text', text: 'working' };
        getInboundDb()
          .prepare(
            `INSERT INTO messages_in (id, kind, timestamp, status, trigger, content)
             VALUES ('task-b', 'task', ?, 'pending', 1, ?)`,
          )
          .run(
            new Date().toISOString(),
            JSON.stringify({ prompt: 'check', script: `echo run >> runs; sleep 1; echo '{"wakeAgent":false}'` }),
          );
        await waitFor(() => fs.existsSync(runs)); // the poller's script has started
        throw new Error('SDK crashed mid-turn');
      })(),
      push: () => {},
      end: () => {},
      abort: () => {},
    }),
  };
  const loop = runPollLoop({
    provider,
    providerContract: CONTRACT,
    providerName: 'mock',
    cwd: dir,
    signal: controller.signal,
  });
  try {
    await waitFor(() => ackStatus('task-b') === 'completed');
    await new Promise((resolve) => setTimeout(resolve, 1500)); // room for a second run to show
  } finally {
    controller.abort();
    await loop;
  }
  const lines = fs.readFileSync(runs, 'utf8').trim().split('\n');
  fs.rmSync(dir, { recursive: true, force: true });
  expect(lines).toEqual(['run']);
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

it('sees a slash command behind a full batch of queued follow-ups', async () => {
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
      events: (async function* (): AsyncGenerator<ProviderEvent> {
        // Ten at once: one queued turn that fills the default batch of 10.
        for (let i = 0; i < 10; i++) insertMessage(`queued-${i}`);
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
    // The wait is the assertion: it times out if the poller never sees the command.
    await waitFor(() => ackStatus('clear-command') === 'completed');
  } finally {
    controller.abort();
    release();
    await loop;
  }
});

it('sees a slash command behind a full batch of held follow-ups, and gives them a turn of their own', async () => {
  const controller = new AbortController();
  const prompts: string[] = [];
  let heldWhenNextTurnStarts: string | undefined;
  let release: () => void = () => {};
  const aborted = new Promise<void>((resolve) => {
    release = resolve;
  });
  const provider: AgentProvider = {
    registerMemorySessionHook: () => {},
    isSessionInvalid: () => false,
    query: (input) => {
      prompts.push(input.prompt);
      if (prompts.length === 1) {
        return {
          events: (async function* (): AsyncGenerator<ProviderEvent> {
            // Ten at once fill the default batch of 10; a steering provider holds them.
            for (let i = 0; i < 10; i++) insertMessage(`queued-${i}`);
            await new Promise((resolve) => setTimeout(resolve, 600)); // a poller tick holds them
            insertMessage('clear-command', '/clear');
            await aborted;
          })(),
          push: () => {},
          steersRunningTurn: true,
          end: () => {},
          abort: release,
        };
      }
      heldWhenNextTurnStarts = ackStatus('queued-0');
      return {
        events: (async function* (): AsyncGenerator<ProviderEvent> {
          yield { type: 'result', text: '' };
        })(),
        push: () => {},
        steersRunningTurn: true,
        end: () => {},
        abort: () => {},
      };
    },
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
    release();
    await loop;
  }
  // The cancel left them pending, never seen by the model: the next batch is their own turn.
  expect([prompts[1]?.includes('queued-0'), heldWhenNextTurnStarts, ackStatus('queued-0')]).toEqual([
    true,
    'processing',
    'completed',
  ]);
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
  expect(ackStatus('request-a')).toBeUndefined();
  expect(getUndeliveredMessages().map((row) => JSON.parse(row.content).text)).toEqual([NOTICE]);
});
