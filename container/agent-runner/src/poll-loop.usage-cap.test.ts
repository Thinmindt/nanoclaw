/**
 * A usage cap fails a task run at once (nanoclaw-76). The SDK messages are the
 * shapes the pinned CLI sent against a stub answering as a capped account,
 * fed through the real Claude provider into processQuery.
 */
import { afterEach, beforeEach, expect, it, mock } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { markProcessing } from './db/messages-in.js';
import { getUndeliveredMessages, writeMessageOut } from './db/messages-out.js';
import { GENERIC_FAILURE_NOTICE, type RoutingContext } from './formatter.js';
import { closeSessionDb, getInboundDb, getOutboundDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import { processQuery } from './poll-loop.js';

/** SDK messages, or steps run between them (a send the turn makes mid-turn). */
const sdkMessages: unknown[] = [];
mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  query: () =>
    (async function* () {
      for (const message of sdkMessages) {
        if (typeof message === 'function') await message();
        else yield message;
      }
    })(),
}));

await import('./providers/index.js');
await import('./provider-contracts/index.js');
const { createProvider } = await import('./providers/factory.js');
const { MEMORY_SESSION_HOOK } = await import('./memory/session-hook.js');

const SPEND_CAP = "You've hit your monthly spend limit. Switch to another model to continue.";
const BILLING_ERROR = '403 billing_error: Spending limit reached. Update your billing settings to continue.';
const OVERAGE_RESETS_AT = 1_799_011_619;
const RESETS = new Date(OVERAGE_RESETS_AT * 1000).toISOString();
const CREDITS_REFUSED = {
  type: 'rate_limit_event',
  rate_limit_info: {
    status: 'rejected',
    overageStatus: 'rejected',
    overageResetsAt: OVERAGE_RESETS_AT,
    overageDisabledReason: 'org_level_disabled_until',
    isUsingOverage: false,
    errorCode: 'credits_required',
  },
};
const WINDOW_REFUSED = {
  type: 'rate_limit_event',
  rate_limit_info: { status: 'rejected', resetsAt: 1_797_301_623, rateLimitType: 'five_hour', isUsingOverage: false },
};
const errorResult = (result: string) => ({ type: 'result', subtype: 'success', is_error: true, result });
const SEND = () =>
  writeMessageOut({
    id: 'sent-1',
    kind: 'chat',
    platform_id: 'chan-1',
    channel_type: 'discord',
    thread_id: null,
    content: JSON.stringify({ text: 'Started the nightly.' }),
  });

const TASK: RoutingContext = {
  platformId: null,
  channelType: null,
  threadId: 'system:tasks:t1',
  inReplyTo: 't1',
  taskRun: true,
};
const CHAT: RoutingContext = { platformId: 'chan-1', channelType: 'discord', threadId: null, inReplyTo: 't1' };

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-cap-'));
  sdkMessages.length = 0;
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
  fs.rmSync(tmp, { recursive: true, force: true });
});

function newQuery() {
  const provider = createProvider('claude');
  provider.registerMemorySessionHook(MEMORY_SESSION_HOOK);
  const query = provider.query({ prompt: 'nightly', cwd: tmp });
  query.push = () => {};
  return query;
}

/** One turn on `routing`, its row claimed as the loop claims it. */
async function runTurn(routing: RoutingContext, messages: unknown[]): Promise<void> {
  sdkMessages.push(...messages);
  markProcessing(['t1']);
  await processQuery(newQuery(), routing, ['t1'], 'claude', undefined, 'nightly', undefined, true);
}

const ackStatus = () =>
  (getOutboundDb().prepare("SELECT status FROM processing_ack WHERE message_id = 't1'").get() as { status: string })
    .status;
const rows = (kind: string) =>
  getUndeliveredMessages()
    .filter((row) => row.kind === kind)
    .map((row) => JSON.parse(row.content).text as string);

it.each([
  [
    'a rejected credits event, whatever the error text',
    [CREDITS_REFUSED, errorResult("You're out of usage credits")],
    `stopped by usage cap: You're out of usage credits (resets ${RESETS})`,
  ],
  [
    'a rejected out-of-credits event outside any window',
    [
      {
        type: 'rate_limit_event',
        rate_limit_info: { status: 'rejected', overageDisabledReason: 'out_of_credits', isUsingOverage: false },
      },
      errorResult("You're out of usage credits"),
    ],
    "stopped by usage cap: You're out of usage credits",
  ],
  [
    'a rejected credits event before an error with no text',
    [CREDITS_REFUSED, { type: 'result', subtype: 'error_during_execution', is_error: true, errors: [] }],
    `stopped by usage cap: Out of credits (resets ${RESETS})`,
  ],
  [
    'a rejected credits event before an unlisted errors[] entry',
    [
      CREDITS_REFUSED,
      {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        errors: ['403 billing_error: New wording.'],
      },
    ],
    `stopped by usage cap: 403 billing_error: New wording. (resets ${RESETS})`,
  ],
  ['a listed result text, after a send', [SEND, errorResult(SPEND_CAP)], `stopped by usage cap: ${SPEND_CAP}`],
  [
    'a listed errors[] entry',
    [{ type: 'result', subtype: 'error_during_execution', is_error: true, errors: [BILLING_ERROR] }],
    `stopped by usage cap: ${BILLING_ERROR}`,
  ],
  [
    'a listed errors[] entry behind an unlisted one',
    [
      {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        errors: ['API Error: 529 overloaded_error', BILLING_ERROR],
      },
    ],
    `stopped by usage cap: ${BILLING_ERROR}`,
  ],
  [
    'a listed notice, without its chat hint',
    [errorResult('Credit balance is too low')],
    'stopped by usage cap: Credit balance is too low',
  ],
])(
  'fails a task run stopped by %s, with one run-log line and no chat row of its own',
  async (_label, messages, line) => {
    await runTurn(TASK, messages);

    expect(ackStatus()).toBe('failed');
    expect(rows('task_log')).toEqual([line]);
    expect(rows('chat')).toEqual(messages.includes(SEND) ? ['Started the nightly.'] : []);
  },
);

it('control: a window limit after a send is acked completed and logs its own error, as before', async () => {
  const limit = "You've hit your 5-hour limit · resets 2:27am (UTC)";
  await runTurn(TASK, [SEND, WINDOW_REFUSED, errorResult(limit)]);

  expect(ackStatus()).toBe('completed');
  expect(rows('task_log')).toEqual([limit]);
});

it('control: a window limit with no extra-usage credits left stays claimed for a retry', async () => {
  const limit = "You've hit your 5-hour limit · resets 2:27am (UTC)";
  const windowOutOfCredits = {
    type: 'rate_limit_event',
    rate_limit_info: {
      status: 'rejected',
      resetsAt: 1_797_301_624,
      rateLimitType: 'five_hour',
      overageStatus: 'rejected',
      overageResetsAt: 1_799_011_624,
      overageDisabledReason: 'out_of_credits',
      isUsingOverage: false,
    },
  };
  await runTurn(TASK, [windowOutOfCredits, errorResult(limit)]);

  expect(ackStatus()).toBe('processing');
  expect(rows('task_log')).toEqual([limit]);
});

it('leaves a completed task turn completed when a turn the SDK starts on its own after it is capped', async () => {
  await runTurn(TASK, [
    { type: 'result', subtype: 'success', is_error: false, result: 'done' },
    errorResult(SPEND_CAP),
  ]);

  expect(ackStatus()).toBe('completed');
});

it('keeps the chat route as before: a capped turn there gets the generic notice', async () => {
  await runTurn(CHAT, [CREDITS_REFUSED, errorResult(SPEND_CAP)]);

  expect(ackStatus()).toBe('processing');
  expect(rows('chat')).toEqual([GENERIC_FAILURE_NOTICE]);
});

async function resultEvents(messages: unknown[]) {
  sdkMessages.push(...messages);
  const results: unknown[] = [];
  for await (const event of newQuery().events) if (event.type === 'result') results.push(event);
  return results;
}

it('carries a refused-credits event to its own turn only', async () => {
  const [capped, next] = await resultEvents([
    CREDITS_REFUSED,
    errorResult("You're out of usage credits"),
    errorResult('API Error: 529 overloaded_error'),
  ]);
  expect(capped).toMatchObject({ classification: 'quota' });
  expect(next).not.toHaveProperty('classification');
});

it.each([
  ['a successful result quoting the spend-limit sentence', [{ type: 'result', is_error: false, result: SPEND_CAP }]],
  ['an error whose text holds the spend-limit sentence and more', [errorResult(`${SPEND_CAP} Contact support.`)]],
  [
    'a successful result after a refused-credits event (a helper refused)',
    [CREDITS_REFUSED, { type: 'result', subtype: 'success', is_error: false, result: 'done' }],
  ],
  [
    'a warning event before an error not on the list',
    [
      { type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', utilization: 0.95 } },
      errorResult('API Error: 429 rate_limit_error'),
    ],
  ],
])('does not mark %s as a cap stop', async (_label, messages) => {
  const [result] = await resultEvents(messages);
  expect(result).not.toHaveProperty('classification');
});

it('keeps the credit-balance notice and its chat hint, marked as a cap stop', async () => {
  const [result] = await resultEvents([errorResult('Credit balance is too low')]);
  expect(result).toMatchObject({
    text: null,
    error:
      "Credit balance is too low\nWhoever runs this NanoClaw needs to fix this outside the chat. Please don't send keys or passwords here.",
    classification: 'quota',
  });
});
