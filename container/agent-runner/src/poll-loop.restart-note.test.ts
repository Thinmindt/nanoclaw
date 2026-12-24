/**
 * What a conversation reads first after the host stopped its container mid-job and started it again with a
 * note (`src/container-restart.ts`): the note and the messages the old container had not finished, in one turn.
 */
import { afterEach, beforeEach, expect, it } from 'bun:test';

import { markProcessing } from './db/messages-in.js';
import { closeSessionDb, getInboundDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import { runPollLoop } from './poll-loop.js';
import type { AgentProvider } from './providers/types.js';

beforeEach(initTestSessionDb);
afterEach(closeSessionDb);

function insert(id: string, text: string, onWake = 0, kind = 'chat'): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, on_wake, platform_id, channel_type, content)
       VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 2 FROM messages_in), ?, ?, 'pending', 1, ?, 'c', 'slack', ?)`,
    )
    .run(id, kind, new Date().toISOString(), onWake, JSON.stringify({ text, prompt: text }));
}

/** The first prompt of a fresh container's loop. */
async function firstPrompt(): Promise<string> {
  const controller = new AbortController();
  let first = '';
  const provider: AgentProvider = {
    registerMemorySessionHook: () => {},
    isSessionInvalid: () => false,
    query: ({ prompt }) => {
      first = prompt;
      return {
        events: (async function* () {
          controller.abort();
        })(),
        push: () => {},
        end: () => {},
        abort: () => {},
      };
    },
  };
  await runPollLoop({ provider, providerName: 'mock', cwd: '/workspace/agent', signal: controller.signal });
  return first;
}

// 12 is past the 10 messages one prompt takes, and only a container's first look sees the note.
it.each([
  [1, 'chat'],
  [12, 'chat'],
  [1, 'task'],
])('reads the note and its old messages in one turn, with %i of them unfinished (%s)', async (unfinished, kind) => {
  for (let i = 1; i <= unfinished; i++) insert(`m${i}`, `old message ${i}.`, 0, kind);
  markProcessing(['m1']);
  insert('note', 'The operator stopped this job.', 1);
  const prompt = await firstPrompt();
  expect(prompt).toContain('old message 1.');
  expect(prompt).toContain('The operator stopped this job.');
});
