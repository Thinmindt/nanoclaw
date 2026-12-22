/**
 * A provider may fold a message pushed during a running turn into that turn
 * and answer both with one result (`answeredInputs`). The runner settles the
 * folded messages with that result and drops their queued turns, so it never
 * waits for a turn that will not come (docs/db-session.md, processing_ack).
 * Each case but the control fails when the runner counts one result per push.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, expect, it, setDefaultTimeout, setSystemTime, spyOn } from 'bun:test';

import { FAILURE_NOTICE_FIELD } from './formatter.js';
import { getAgentMailbox } from './mailbox/index.js';
import { closeSessionDb, getInboundDb, getOutboundDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import { runPollLoop } from './poll-loop.js';
import type { AgentProvider, ProviderEvent } from './providers/types.js';

const CONTRACT = { textDelivery: 'mid-turn-complete', commands: { formatting: 'xml' } } as const;
// Several cases wait out three poller ticks.
setDefaultTimeout(20_000);

function insertMessage(id: string, thread: string, kind = 'chat'): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in
       (id, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content)
       VALUES (?, ?, ?, 'pending', 1, 'channel-1', 'slack', ?, ?)`,
    )
    .run(id, kind, new Date().toISOString(), thread, JSON.stringify({ text: id, prompt: id }));
}

const ackStatus = (id: string) =>
  (
    getOutboundDb().prepare('SELECT status FROM processing_ack WHERE message_id = ?').get(id) as {
      status: string;
    } | null
  )?.status;

const outbound = () =>
  (
    getOutboundDb()
      .prepare("SELECT thread_id, content FROM messages_out WHERE kind = 'chat' ORDER BY seq")
      .all() as Array<{
      thread_id: string;
      content: string;
    }>
  ).map((row) => ({ thread: row.thread_id, ...(JSON.parse(row.content) as Record<string, unknown>) }));
/** [thread, text] of each reply, failure notices left out. */
const replies = () =>
  outbound()
    .filter((row) => !row[FAILURE_NOTICE_FIELD])
    .map((row) => [row.thread, row.text]);
/** The thread of each failure notice. */
const notices = () =>
  outbound()
    .filter((row) => row[FAILURE_NOTICE_FIELD])
    .map((row) => row.thread);

/**
 * Is any claim one the host's stuck check would kill for once 60 s pass?
 * src/reconcile-session.ts (decideStuckAction) spares a claim only when the
 * heartbeat's mtime is strictly later than the claim's status_changed.
 */
function claimsNoHeartbeatPostdates(): string[] {
  const heartbeat = fs.statSync(process.env.NANOCLAW_HEARTBEAT_PATH!).mtimeMs;
  const claims = getOutboundDb()
    .prepare("SELECT message_id, status_changed FROM processing_ack WHERE status = 'processing'")
    .all() as Array<{ message_id: string; status_changed: string }>;
  return claims.filter((claim) => !(heartbeat > Date.parse(claim.status_changed))).map((claim) => claim.message_id);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Long enough for three ticks of the follow-up poller (500 ms). */
const THREE_POLLS = 1600;

// A monotonic clock, so a step in the wall clock cannot end a wait early.
async function waitFor(predicate: () => boolean, timeoutMs = 2500): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error('Timed out waiting for provider progress');
    await sleep(10);
  }
}

/** The prompt each exchange was archived with, as the ids of the messages it carries. */
let archived: string[][] = [];
/** The prompt each query started with, as the ids of the messages it carries. */
let queried: string[][] = [];
const IDS = ['request-a', 'request-b', 'request-c'];

/**
 * Run the loop until `until` holds. The test scripts the first query's
 * events; a later query, for rows a turn left pending, ends at once.
 */
async function runLoop(
  events: (pushes: string[]) => AsyncGenerator<ProviderEvent>,
  until: () => boolean,
): Promise<void> {
  const controller = new AbortController();
  const pushes: string[] = [];
  let queries = 0;
  const provider: AgentProvider = {
    registerMemorySessionHook: () => {},
    isSessionInvalid: () => false,
    onExchangeComplete: (exchange) => archived.push(IDS.filter((id) => exchange.prompt.includes(id))),
    query: (input) => {
      queried.push(IDS.filter((id) => input.prompt.includes(id)));
      return {
        events: queries++ === 0 ? events(pushes) : (async function* () {})(),
        push: (prompt) => pushes.push(prompt),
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
    await waitFor(until, 15_000);
  } finally {
    controller.abort();
  }
  await loop;
}

let tmp: string;
let prevHeartbeat: string | undefined;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'folded-turns-'));
  prevHeartbeat = process.env.NANOCLAW_HEARTBEAT_PATH;
  process.env.NANOCLAW_HEARTBEAT_PATH = path.join(tmp, 'heartbeat');
  archived = [];
  queried = [];
  initTestSessionDb();
  getInboundDb().exec(
    `INSERT INTO destinations (name, display_name, type, channel_type, platform_id)
     VALUES ('main', 'Main', 'channel', 'slack', 'channel-1')`,
  );
});
afterEach(() => {
  closeSessionDb();
  if (prevHeartbeat === undefined) delete process.env.NANOCLAW_HEARTBEAT_PATH;
  else process.env.NANOCLAW_HEARTBEAT_PATH = prevHeartbeat;
  fs.rmSync(tmp, { recursive: true, force: true });
});

it('settles a message folded into the running turn at that result, and never pushes it again', async () => {
  insertMessage('request-a', 'thread-1');
  const seen: unknown[] = [];
  await runLoop(
    async function* (pushes) {
      insertMessage('request-b', 'thread-2');
      await waitFor(() => pushes.length === 1); // pushed while A runs
      yield { type: 'text', text: '<message to="main">Answered A and B</message>' };
      yield { type: 'result', text: '', answeredInputs: 2 };
      await sleep(THREE_POLLS);
      seen.push(['request-a', 'request-b'].map(ackStatus), pushes.length);
    },
    () => seen.length > 0,
  );
  expect(seen).toEqual([['completed', 'completed'], 1]);
});

it('then gives a message that was not folded its own claim, thread and ack', async () => {
  insertMessage('request-a', 'thread-1');
  const seen: unknown[] = [];
  await runLoop(
    async function* (pushes) {
      insertMessage('request-b', 'thread-2');
      await waitFor(() => pushes.length === 1);
      yield { type: 'text', text: '<message to="main">Answered A and B</message>' };
      yield { type: 'result', text: 'Done', answeredInputs: 2 };
      insertMessage('request-c', 'thread-3');
      await waitFor(() => pushes.length === 2);
      seen.push(ackStatus('request-c')); // claimed at its own start
      yield { type: 'text', text: '<message to="main">Answered C</message>' };
      yield { type: 'result', text: 'Done' };
      seen.push(ackStatus('request-c'), replies());
    },
    () => seen.length === 3,
  );
  // The exchange archive pairs each result with the prompts it answered.
  expect([...seen, archived]).toEqual([
    'processing',
    'completed',
    [
      ['thread-1', 'Answered A and B'],
      ['thread-3', 'Answered C'],
    ],
    [['request-a', 'request-b'], ['request-c']],
  ]);
});

it('settles three messages folded into one turn the same way', async () => {
  insertMessage('request-a', 'thread-1');
  const seen: unknown[] = [];
  await runLoop(
    async function* (pushes) {
      insertMessage('request-b', 'thread-2');
      await waitFor(() => pushes.length === 1);
      insertMessage('request-c', 'thread-3');
      await waitFor(() => pushes.length === 2); // a queued turn each
      yield { type: 'text', text: '<message to="main">Answered all three</message>' };
      yield { type: 'result', text: '', answeredInputs: 3 };
      await sleep(THREE_POLLS);
      seen.push(['request-a', 'request-b', 'request-c'].map(ackStatus), pushes.length);
    },
    () => seen.length > 0,
  );
  expect(seen).toEqual([['completed', 'completed', 'completed'], 2]);
});

it('control: with no folding each turn keeps its own ack and thread', async () => {
  insertMessage('request-a', 'thread-1');
  const seen: unknown[] = [];
  await runLoop(
    async function* (pushes) {
      insertMessage('request-b', 'thread-2');
      await waitFor(() => pushes.length === 1);
      yield { type: 'text', text: '<message to="main">Answered A</message>' };
      yield { type: 'result', text: '' };
      seen.push(['request-a', 'request-b'].map(ackStatus));
      yield { type: 'text', text: '<message to="main">Answered B</message>' };
      yield { type: 'result', text: '' };
      seen.push(['request-a', 'request-b'].map(ackStatus), replies());
    },
    () => seen.length === 3,
  );
  expect(seen).toEqual([
    ['completed', 'processing'],
    ['completed', 'completed'],
    [
      ['thread-1', 'Answered A'],
      ['thread-2', 'Answered B'],
    ],
  ]);
});

// Control: a result that folded nothing leaves the archive's prompts as they were.
it('archives a result no input of ours started with the query prompt, as before', async () => {
  insertMessage('request-a', 'thread-1');
  await runLoop(
    async function* () {
      yield { type: 'text', text: '<message to="main">Answered A</message>' };
      yield { type: 'result', text: 'Done' };
      yield { type: 'result', text: 'Done again' }; // no input of ours started it
    },
    () => archived.length === 2,
  );
  expect(archived).toEqual([['request-a'], ['request-a']]);
});

it('completes every message of a folded turn that failed after sending something', async () => {
  insertMessage('request-a', 'thread-1');
  const seen: unknown[] = [];
  await runLoop(
    async function* (pushes) {
      insertMessage('request-b', 'thread-2');
      await waitFor(() => pushes.length === 1);
      yield { type: 'text', text: '<message to="main">Partial answer</message>' };
      yield { type: 'result', text: null, isError: true, error: 'API Error: 529 overloaded_error', answeredInputs: 2 };
      seen.push(['request-a', 'request-b'].map(ackStatus));
    },
    () => seen.length > 0,
  );
  expect(seen).toEqual([['completed', 'completed']]);
});

const FAILED = { type: 'result', text: null, isError: true, error: 'API Error: 529 overloaded_error' } as const;

/** A runs; B and C are pushed while it does, on `threads`; one failed result answers all three and sends nothing. */
async function* failedFoldOfThree(pushes: string[], threads: [string, string]): AsyncGenerator<ProviderEvent> {
  insertMessage('request-b', threads[0]);
  await waitFor(() => pushes.length === 1);
  insertMessage('request-c', threads[1]);
  await waitFor(() => pushes.length === 2);
  yield { ...FAILED, answeredInputs: 3 };
}

it('keeps all three messages of a silently failed folded turn claimed, under a later heartbeat, and pushes none again', async () => {
  insertMessage('request-a', 'thread-1');
  const seen: unknown[] = [];
  await runLoop(
    async function* (pushes) {
      yield* failedFoldOfThree(pushes, ['thread-2', 'thread-3']);
      seen.push(claimsNoHeartbeatPostdates());
      await sleep(THREE_POLLS);
      seen.push(['request-a', 'request-b', 'request-c'].map(ackStatus), pushes.length);
    },
    () => seen.length > 1,
  );
  expect(seen).toEqual([[], ['processing', 'processing', 'processing'], 2]);
});

it('keeps them claimed when a turn the SDK starts by itself then gives a result', async () => {
  insertMessage('request-a', 'thread-1');
  const seen: unknown[] = [];
  await runLoop(
    async function* (pushes) {
      yield* failedFoldOfThree(pushes, ['thread-2', 'thread-3']);
      yield { type: 'result', text: '' }; // no input of ours started it
      seen.push(['request-a', 'request-b', 'request-c'].map(ackStatus));
    },
    () => seen.length > 0,
  );
  expect(seen).toEqual([['processing', 'processing', 'processing']]);
});

it('keeps them claimed, and notices no thread again, when a turn the SDK starts by itself sends something and fails', async () => {
  insertMessage('request-a', 'thread-1');
  const seen: unknown[] = [];
  await runLoop(
    async function* (pushes) {
      yield* failedFoldOfThree(pushes, ['thread-2', 'thread-3']);
      yield { type: 'text', text: '<message to="main">Sent by a turn of its own</message>' };
      yield FAILED; // no input of ours started it
      seen.push(IDS.map(ackStatus), notices());
    },
    () => seen.length > 0,
  );
  expect(seen).toEqual([
    ['processing', 'processing', 'processing'],
    ['thread-1', 'thread-2', 'thread-3'],
  ]);
});

it('handles a silently failed folded turn at once when the wall clock stands still, and later stamps keep the heartbeat after its claims', async () => {
  insertMessage('request-a', 'thread-1');
  const seen: unknown[] = [];
  await runLoop(
    async function* (pushes) {
      insertMessage('request-b', 'thread-2');
      await waitFor(() => pushes.length === 1);
      const now = Date.now();
      setSystemTime(now);
      // A wait on the stopped clock would spin: reads past a bound fail by name.
      let reads = 0;
      const clock = spyOn(Date, 'now').mockImplementation(() => {
        if (++reads > 10_000) throw new Error('waited on a stalled clock');
        return now;
      });
      const started = performance.now();
      try {
        yield { ...FAILED, answeredInputs: 2 };
        seen.push(performance.now() - started < 1000);
        // Each event stamps the heartbeat, here in the claim's own millisecond.
        yield { type: 'text', text: '<internal>still working</internal>' };
        seen.push(claimsNoHeartbeatPostdates());
      } finally {
        clock.mockRestore();
        setSystemTime();
      }
      seen.push(['request-a', 'request-b'].map(ackStatus));
    },
    () => seen.length > 2,
  );
  expect(seen).toEqual([true, [], ['processing', 'processing']]);
});

const CAP = { type: 'result', text: null, isError: true, classification: 'quota', cause: 'Out of credits' } as const;

it('under a usage cap, fails a task run but holds a chat message folded into it for the retry', async () => {
  insertMessage('task-a', 'thread-1', 'task');
  const seen: unknown[] = [];
  await runLoop(
    async function* (pushes) {
      insertMessage('request-b', 'thread-2');
      await waitFor(() => pushes.length === 1);
      yield { ...CAP, answeredInputs: 2 };
      seen.push(['task-a', 'request-b'].map(ackStatus), claimsNoHeartbeatPostdates(), notices());
    },
    () => seen.length > 0,
  );
  expect(seen).toEqual([['failed', 'processing'], [], ['thread-2']]);
});

it('under a usage cap, fails a task run folded into a chat turn and does not retry it', async () => {
  insertMessage('request-a', 'thread-1');
  const seen: unknown[] = [];
  await runLoop(
    async function* (pushes) {
      insertMessage('task-b', 'thread-2', 'task');
      await waitFor(() => pushes.length === 1);
      yield { ...CAP, answeredInputs: 2 };
      await sleep(THREE_POLLS);
      seen.push(['request-a', 'task-b'].map(ackStatus), pushes.length, notices());
    },
    () => seen.length > 0,
  );
  // A task run reports through its run log, never a notice.
  expect(seen).toEqual([['processing', 'failed'], 1, ['thread-1']]);
});

/** Make the ack write of `status` numbered `n` (from 1) throw, as a locked database does. */
function failAck(status: string, n = 1) {
  const operations = getAgentMailbox().operations;
  const mark = operations.markMessages.bind(operations);
  let writes = 0;
  return spyOn(operations, 'markMessages').mockImplementation((ids, to) => {
    // Marking no ids writes nothing.
    if (ids.length > 0 && to === status && ++writes === n) throw new Error('database is locked');
    return mark(ids, to);
  });
}

it('still fails a capped task run when its ack write threw and the stream ends', async () => {
  insertMessage('task-a', 'thread-1', 'task');
  const spy = failAck('failed');
  try {
    await runLoop(
      async function* (pushes) {
        insertMessage('request-b', 'thread-2');
        await waitFor(() => pushes.length === 1);
        yield { ...CAP, answeredInputs: 2 };
      },
      () => notices().length === 1,
    );
  } finally {
    spy.mockRestore();
  }
  expect(['task-a', 'request-b'].map(ackStatus)).toEqual(['failed', 'processing']);
});

it('holds a task run that follows a capped turn for the retry when its stream ends with no result', async () => {
  insertMessage('request-a', 'thread-1');
  await runLoop(
    async function* (pushes) {
      insertMessage('task-b', 'thread-2', 'task');
      await waitFor(() => pushes.length === 1); // its own turn, not folded
      yield CAP;
      throw new Error('SDK crashed mid-turn');
    },
    () => ackStatus('task-b') !== undefined,
  );
  expect(['request-a', 'task-b'].map(ackStatus)).toEqual(['processing', 'processing']);
});

it('settles a failed folded turn when the stream ends if its ack write threw', async () => {
  insertMessage('request-a', 'thread-1');
  const spy = failAck('completed');
  try {
    await runLoop(
      async function* (pushes) {
        insertMessage('request-b', 'thread-2');
        await waitFor(() => pushes.length === 1);
        yield { type: 'text', text: '<message to="main">Partial answer</message>' };
        yield { ...FAILED, answeredInputs: 2 };
      },
      () => notices().length === 2,
    );
  } finally {
    spy.mockRestore();
  }
  expect(['request-a', 'request-b'].map(ackStatus)).toEqual(['completed', 'completed']);
});

it('claims a silently failed folded turn when the stream ends if its claim write threw', async () => {
  insertMessage('request-a', 'thread-1');
  const spy = failAck('processing', 2); // the first is the turn's own claim
  const end = performance.now() + 2 * THREE_POLLS;
  try {
    await runLoop(
      async function* (pushes) {
        insertMessage('request-b', 'thread-2');
        await waitFor(() => pushes.length === 1);
        yield { ...FAILED, answeredInputs: 2 };
      },
      () => performance.now() > end,
    );
  } finally {
    spy.mockRestore();
  }
  // Left pending, B would start a query of its own before the host retries A.
  expect([['request-a', 'request-b'].map(ackStatus), claimsNoHeartbeatPostdates(), notices(), queried]).toEqual([
    ['processing', 'processing'],
    [],
    ['thread-1', 'thread-2'],
    [['request-a']],
  ]);
});

it('completes an answered folded turn when the stream ends if its ack write threw', async () => {
  insertMessage('request-a', 'thread-1');
  const spy = failAck('completed');
  const end = performance.now() + 2 * THREE_POLLS;
  try {
    await runLoop(
      async function* (pushes) {
        insertMessage('request-b', 'thread-2');
        await waitFor(() => pushes.length === 1);
        yield { type: 'text', text: '<message to="main">Answered A and B</message>' };
        yield { type: 'result', text: '', answeredInputs: 2 };
      },
      () => performance.now() > end,
    );
  } finally {
    spy.mockRestore();
  }
  expect([['request-a', 'request-b'].map(ackStatus), queried]).toEqual([['completed', 'completed'], [['request-a']]]);
});

/** Make the outbound write numbered `n` (from 1) throw, as a locked database does. */
function failWrite(n: number) {
  const operations = getAgentMailbox().operations;
  const write = operations.writeMessageOut.bind(operations);
  let writes = 0;
  return spyOn(operations, 'writeMessageOut').mockImplementation((message) => {
    if (++writes === n) throw new Error('database is locked');
    return write(message);
  });
}

it('notices each thread of a failed folded turn once', async () => {
  insertMessage('request-a', 'thread-1');
  const seen: unknown[] = [];
  await runLoop(
    async function* (pushes) {
      yield* failedFoldOfThree(pushes, ['thread-2', 'thread-1']);
      seen.push(notices());
    },
    () => seen.length > 0,
  );
  expect(seen).toEqual([['thread-1', 'thread-2']]);
});

it('when a later notice throws, holds the turn for the retry and notices only the thread that missed out', async () => {
  insertMessage('request-a', 'thread-1');
  const spy = failWrite(3);
  try {
    await runLoop(
      async function* (pushes) {
        yield* failedFoldOfThree(pushes, ['thread-2', 'thread-3']);
      },
      () => notices().length === 3,
    );
  } finally {
    spy.mockRestore();
  }
  expect([notices(), IDS.map(ackStatus)]).toEqual([
    ['thread-1', 'thread-2', 'thread-3'],
    ['processing', 'processing', 'processing'],
  ]);
});

it('settles and notices the next turn on its own after a failed folded turn', async () => {
  insertMessage('request-a', 'thread-1');
  await runLoop(
    async function* (pushes) {
      insertMessage('request-b', 'thread-2');
      await waitFor(() => pushes.length === 1);
      yield { ...FAILED, answeredInputs: 2 };
      insertMessage('request-c', 'thread-1');
      await waitFor(() => pushes.length === 2); // C's own turn
      yield { type: 'text', text: '<message to="main">Partial answer to C</message>' };
      throw new Error('SDK crashed mid-turn');
    },
    () => ackStatus('request-c') === 'completed' && notices().length === 3,
  );
  expect([IDS.map(ackStatus), notices()]).toEqual([
    ['processing', 'processing', 'completed'],
    ['thread-1', 'thread-2', 'thread-1'],
  ]);
});

it('does not settle a folded result again when its run log write throws', async () => {
  insertMessage('task-a', 'thread-1', 'task');
  const spy = failWrite(1);
  try {
    await runLoop(
      async function* (pushes) {
        insertMessage('request-b', 'thread-2');
        await waitFor(() => pushes.length === 1);
        yield { type: 'result', text: 'Ran the nightly', answeredInputs: 2 };
      },
      () => notices().length === 1,
    );
  } finally {
    spy.mockRestore();
  }
  expect(['task-a', 'request-b'].map(ackStatus)).toEqual(['completed', 'completed']);
});

/** A runs; B and C are pushed while it does; one unwrapped result answers A and B, so a wrap-nudge retry queues behind C. */
async function* nudgeBehindWaitingMessage(pushes: string[]): AsyncGenerator<ProviderEvent> {
  insertMessage('request-b', 'thread-2');
  await waitFor(() => pushes.length === 1);
  insertMessage('request-c', 'thread-3');
  await waitFor(() => pushes.length === 2);
  yield { type: 'result', text: 'Answered A and B without wrapping', answeredInputs: 2 };
  await waitFor(() => pushes.length === 3); // the retry
}

it('runs a wrap-nudge retry and a waiting message separately, each on its own thread and ack', async () => {
  insertMessage('request-a', 'thread-1');
  const seen: unknown[] = [];
  await runLoop(
    async function* (pushes) {
      yield* nudgeBehindWaitingMessage(pushes);
      yield { type: 'text', text: '<message to="main">Answered C</message>' };
      yield { type: 'result', text: '' };
      seen.push(ackStatus('request-c'));
      yield { type: 'text', text: '<message to="main">Answered A, wrapped</message>' };
      yield { type: 'result', text: '' };
      seen.push(['request-a', 'request-b', 'request-c'].map(ackStatus), replies());
    },
    () => seen.length === 3,
  );
  expect(seen).toEqual([
    'completed',
    ['completed', 'completed', 'completed'],
    [
      ['thread-3', 'Answered C'],
      ['thread-1', 'Answered A, wrapped'],
    ],
  ]);
});

it('settles a wrap-nudge retry and a waiting message merged into one result, replying on one of their threads', async () => {
  insertMessage('request-a', 'thread-1');
  const seen: unknown[] = [];
  await runLoop(
    async function* (pushes) {
      yield* nudgeBehindWaitingMessage(pushes);
      yield { type: 'text', text: '<message to="main">Answered C, and A wrapped</message>' };
      yield { type: 'result', text: '', answeredInputs: 2 };
      seen.push(['request-a', 'request-b', 'request-c'].map(ackStatus), replies());
    },
    () => seen.length > 0,
  );
  expect(seen).toEqual([['completed', 'completed', 'completed'], [['thread-3', 'Answered C, and A wrapped']]]);
});
