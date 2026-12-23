/**
 * The count of what a query has running, as the host reads it from
 * `session_state` (docs/db-session.md): written as the provider reports it,
 * and never left over from a query that is gone.
 */
import { afterEach, beforeEach, expect, it } from 'bun:test';

import { setRunningWork } from './db/session-state.js';
import { closeSessionDb, getInboundDb, getOutboundDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import { runPollLoop } from './poll-loop.js';
import type { AgentProvider, ProviderEvent } from './providers/types.js';

const count = () =>
  (
    getOutboundDb().prepare("SELECT value FROM session_state WHERE key = 'running_work'").get() as {
      value: string;
    } | null
  )?.value;

/** Run the loop on one message until the query's events end, then stop it. */
async function runLoop(events: () => AsyncGenerator<ProviderEvent>): Promise<void> {
  const controller = new AbortController();
  const provider: AgentProvider = {
    registerMemorySessionHook: () => {},
    isSessionInvalid: () => false,
    query: () => ({
      events: (async function* () {
        try {
          yield* events();
        } finally {
          controller.abort();
        }
      })(),
      push: () => {},
      end: () => {},
      abort: () => {},
    }),
  };
  await runPollLoop({ provider, providerName: 'mock', cwd: '/workspace/agent', signal: controller.signal });
}

beforeEach(() => {
  initTestSessionDb();
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, trigger, platform_id, channel_type, content)
       VALUES ('m1', 'chat', ?, 'pending', 1, 'channel-1', 'slack', '{"text":"hi"}')`,
    )
    .run(new Date().toISOString());
});
afterEach(closeSessionDb);

it('writes each count, and drops one left by a killed container or by a query that fails', async () => {
  setRunningWork(3);
  const seen: unknown[] = [];
  await runLoop(async function* () {
    seen.push(count());
    yield { type: 'running_work', count: 2 };
    seen.push(count());
    throw new Error('the CLI died');
  });
  expect([...seen, count()]).toEqual(['0', '2', '0']);
});
