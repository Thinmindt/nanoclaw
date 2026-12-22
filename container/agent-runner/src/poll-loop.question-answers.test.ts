/**
 * Answers to question cards (`system` rows) belong to the tool that asked. The
 * loop never reads one, so stray answers cannot crowd messages out, and it
 * closes the questions whose tool died without giving up.
 */
import { afterEach, beforeEach, expect, it } from 'bun:test';

import { getUndeliveredMessages, writeMessageOut } from './db/messages-out.js';
import { closeSessionDb, getInboundDb, getOutboundDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import { askUserQuestion } from './mcp-tools/interactive.js';
import { runPollLoop } from './poll-loop.js';
import type { ProviderEvent } from './providers/types.js';

function insertMessage(id: string, kind: string, content: object): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, content)
       VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 2 FROM messages_in), ?, ?, 'pending', 1, 'channel-1', 'slack', ?)`,
    )
    .run(id, kind, new Date().toISOString(), JSON.stringify(content));
}

/** An answer as the host stores it (src/modules/interactive/index.ts). */
function insertAnswer(questionId: string): void {
  insertMessage(`qr-${questionId}`, 'system', { type: 'question_response', questionId, selectedOption: 'yes' });
}

/** More answers no tool waits for than one read holds (10). */
function insertStrayAnswers(prefix: string): void {
  for (let i = 0; i < 12; i++) insertAnswer(`${prefix}-${i}`);
}

function markedDone(questionId: string): boolean {
  return (
    getOutboundDb()
      .prepare("SELECT 1 FROM processing_ack WHERE message_id = ? AND status = 'completed'")
      .get(`qr-${questionId}`) != null
  );
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = performance.now() + 4000;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error('Timed out waiting');
    await Bun.sleep(10);
  }
}

/** Runs the loop until `until` holds. `prompts` gets every query's prompt and every push. */
async function runLoop(
  prompts: string[],
  until: () => boolean,
  events: () => AsyncGenerator<ProviderEvent> = async function* () {
    yield { type: 'result', text: '' };
  },
): Promise<void> {
  const controller = new AbortController();
  const loop = runPollLoop({
    provider: {
      registerMemorySessionHook: () => {},
      isSessionInvalid: () => false,
      query: ({ prompt }) => {
        prompts.push(prompt);
        let abort = () => {};
        const aborted = new Promise<void>((resolve) => (abort = resolve));
        return {
          events: (async function* () {
            yield* events();
            await aborted;
          })(),
          push: (pushed) => prompts.push(pushed),
          end: () => {},
          abort,
        };
      },
    },
    providerName: 'mock',
    cwd: '/workspace/agent',
    signal: controller.signal,
  });
  try {
    await waitFor(until);
  } finally {
    controller.abort();
    await loop;
  }
}

beforeEach(() => initTestSessionDb());
afterEach(() => closeSessionDb());

it('reads a new message past a full batch of stray answers, idle and during a turn', async () => {
  const prompts: string[] = [];
  insertStrayAnswers('before');
  insertMessage('m-1', 'chat', { text: 'first message' });
  await runLoop(
    prompts,
    () => prompts.length === 2,
    async function* () {
      insertStrayAnswers('during');
      insertMessage('m-2', 'chat', { text: 'second message' });
      yield { type: 'activity' };
    },
  );
  expect(prompts[0]).toContain('first message');
  expect(prompts[1]).toContain('second message');
});

it('leaves an answer to the waiting tool while other messages are read beside it', async () => {
  const prompts: string[] = [];
  let answer: string | undefined;
  insertMessage('m-1', 'chat', { text: 'ask me' });
  await runLoop(
    prompts,
    () => answer !== undefined,
    async function* () {
      yield { type: 'activity' };
      const waiting = askUserQuestion.handler({ title: 'T', question: 'Q?', options: ['yes', 'no'], timeout: 10 });
      await waitFor(() => getUndeliveredMessages().length === 1);
      insertAnswer(getUndeliveredMessages()[0].id);
      insertMessage('beside', 'chat', { text: 'beside' });
      // The tool's next look is a second away; the loop reads in between.
      await waitFor(() => prompts.length === 2);
      answer = (await waiting).content[0].text;
    },
  );
  expect(answer).toBe('yes');
  expect(prompts[1]).not.toContain('<system_response');
});

async function postQuestion(questionId: string): Promise<void> {
  await writeMessageOut({
    id: questionId,
    kind: 'chat-sdk',
    content: JSON.stringify({ type: 'ask_question', questionId, title: 'T', question: 'Q?', options: [] }),
  });
}

it('closes the questions an earlier container left open as it starts, past a row it cannot parse', async () => {
  await writeMessageOut({ id: 'm-out', kind: 'chat', content: JSON.stringify({ text: 'hi' }) });
  await postQuestion('q-old');
  getOutboundDb().prepare("UPDATE messages_out SET seq = 3.5 WHERE id = 'm-out'").run();
  await runLoop([], () => markedDone('q-old'));
  expect(markedDone('m-out')).toBe(false);
});

it('keeps the time an earlier question was marked done', async () => {
  await postQuestion('q-done');
  await postQuestion('q-old');
  getOutboundDb().prepare("INSERT INTO processing_ack VALUES ('qr-q-done', 'completed', '2026-01-01')").run();
  await runLoop([], () => markedDone('q-old'));
  const done = getOutboundDb().prepare("SELECT status_changed FROM processing_ack WHERE message_id = 'qr-q-done'").get();
  expect(done).toEqual({ status_changed: '2026-01-01' });
});

it('closes a question whose query a slash command ended under it', async () => {
  const prompts: string[] = [];
  insertMessage('m-1', 'chat', { text: 'ask me' });
  await runLoop(
    prompts,
    () => markedDone('q-1'),
    async function* () {
      yield { type: 'activity' };
      await postQuestion('q-1');
      insertMessage('m-2', 'chat', { text: '/clear' });
    },
  );
});
