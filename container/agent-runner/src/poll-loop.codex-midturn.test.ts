import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { getUndeliveredMessages } from './db/messages-out.js';
import { closeSessionDb, getInboundDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import { processQuery } from './poll-loop.js';
import { codexRuntimeContract } from './provider-contracts/codex.js';
import type { ProviderEvent } from './providers/types.js';

// A Codex turn as providers/codex.ts yields it: one text event per completed
// agent message, then a result carrying the last message's text.
const CODEX_MID_TURN = codexRuntimeContract.textDelivery === 'mid-turn-complete';
const ROUTING = { platformId: 'chan-1', channelType: 'discord', threadId: null, inReplyTo: 'm1', taskRun: false };
const FIRST = '<message to="main">Checking now.</message>';
const SECOND = '<message to="main">All clear.</message>';

beforeEach(() => {
  initTestSessionDb();
  getInboundDb()
    .prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('main', 'main', 'channel', 'discord', 'chan-1', NULL)`,
    )
    .run();
});

afterEach(() => {
  closeSessionDb();
});

async function run(events: ProviderEvent[], midTurn: boolean): Promise<{ rows: string[]; pushes: string[] }> {
  const pushes: string[] = [];
  async function* stream(): AsyncGenerator<ProviderEvent> {
    yield* events;
  }
  const query = { push: (m: string) => pushes.push(m), end: () => {}, abort: () => {}, events: stream() };
  await processQuery(query, ROUTING, ['m1'], 'codex', undefined, 'prompt', undefined, midTurn);
  const rows = getUndeliveredMessages().map((m) => (JSON.parse(m.content) as { text: string }).text);
  return { rows, pushes };
}

describe("Codex turns through Codex's own contract", () => {
  it.each([
    ["Codex's contract", CODEX_MID_TURN, ['Checking now.', 'All clear.']],
    ["main's 'result' contract (control)", false, ['Checking now.']],
  ])('text, a tool call, text, then an echo of the first block: %s', async (_label, midTurn, expected) => {
    const { rows } = await run(
      [
        { type: 'init', continuation: 'thread-1' },
        { type: 'text', text: FIRST },
        { type: 'activity' },
        { type: 'text', text: SECOND },
        { type: 'text', text: FIRST },
        { type: 'result', text: FIRST },
      ],
      midTurn,
    );

    expect(rows).toEqual(expected);
  });

  it('a one-message turn delivers one row and the result door sends nothing more', async () => {
    const { rows, pushes } = await run(
      [
        { type: 'init', continuation: 'thread-1' },
        { type: 'text', text: FIRST },
        { type: 'result', text: FIRST },
      ],
      CODEX_MID_TURN,
    );

    expect(rows).toEqual(['Checking now.']);
    expect(pushes).toEqual([]);
  });

  it('an unclosed block sends nothing and the wrap-nudge fires', async () => {
    const open = '<message to="main">Checking now.';
    const { rows, pushes } = await run(
      [
        { type: 'init', continuation: 'thread-1' },
        { type: 'text', text: open },
        { type: 'result', text: open },
      ],
      CODEX_MID_TURN,
    );

    expect(rows).toEqual([]);
    expect(pushes.filter((p) => p.includes('was not delivered'))).toHaveLength(1);
  });
});
