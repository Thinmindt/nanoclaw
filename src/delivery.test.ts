/**
 * Delivery race tests.
 *
 * The active poll (1s, running sessions) and the sweep poll (60s, all
 * active sessions) both call deliverSessionMessages. A running session
 * sits in both result sets, so the two timer chains can race on the same
 * outbound row — read-undelivered → call channel API → markDelivered. The
 * INSERT OR IGNORE in markDelivered makes the DB write idempotent, but
 * the channel API has already fired twice → user sees the message twice.
 */
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import type { Adapter, AdapterPostableMessage, RawMessage } from 'chat';

vi.mock('./container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  killContainer: vi.fn(),
  buildAgentGroupImage: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('./config.js', async () => {
  const actual = await vi.importActual<typeof import('./config.js')>('./config.js');
  return {
    ...actual,
    DATA_DIR: `${process.env.TEST_TMP}/nanoclaw-test-delivery`,
    GROUPS_DIR: `${process.env.TEST_TMP}/nanoclaw-test-delivery/groups`,
  };
});

const TEST_DIR = `${process.env.TEST_TMP}/nanoclaw-test-delivery`;

// The split-reply tests below run a real Chat SDK bridge, which imports the webhook server.
vi.mock('./webhook-server.js', () => ({ registerWebhookAdapter: vi.fn() }));

import {
  initTestDb,
  closeDb,
  runMigrations,
  createAgentGroup,
  createMessagingGroup,
  createPendingApproval,
  createPendingQuestion,
  getDb,
  getPendingQuestion,
  getSession,
} from './db/index.js';
import { getAskQuestionRender } from './db/sessions.js';
import { getDeliveredIds } from './mailbox/sqlite/session-db.js';
import { inboundDbPath, outboundDbPath } from './mailbox/sqlite/paths.js';
import { destroySessionMailbox, resolveSession, resolveTaskSession, withMailboxSession } from './session-manager.js';
import {
  _resetDeliveryStateForTesting,
  deliverSessionMessages,
  failureNotice,
  isFailureNotice,
  QUESTION_ID,
  registerDeliveryAction,
  registerDeliveryBatchPreview,
  registerPostDeliveryHook,
  setDeliveryAdapter,
} from './delivery.js';
import { unguarded } from './guard/index.js';
import {
  createChannelDeliveryAdapter,
  initChannelAdapters,
  registerChannelAdapter,
  teardownChannelAdapters,
} from './channels/channel-registry.js';
import { createChatSdkBridge } from './channels/chat-sdk-bridge.js';
import { createDestination } from './modules/agent-to-agent/db/agent-destinations.js';
import { createPendingChannelApproval } from './modules/permissions/db/pending-channel-approvals.js';
import { createPendingSenderApproval } from './modules/permissions/db/pending-sender-approvals.js';
import { getAgentMailbox } from './mailbox/index.js';
import { log } from './log.js';

function openInboundDb(agentGroupId: string, sessionId: string): Database.Database {
  return new Database(inboundDbPath(agentGroupId, sessionId));
}

function now(): string {
  return new Date().toISOString();
}

async function seedAgentAndChannel(): Promise<void> {
  await createAgentGroup({
    id: 'ag-1',
    name: 'Test Agent',
    folder: 'test-agent',
    agent_provider: null,
    created_at: now(),
  });
  await createMessagingGroup({
    id: 'mg-1',
    channel_type: 'telegram',
    platform_id: 'telegram:123',
    name: 'Test Chat',
    is_group: 0,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
}

function insertOutbound(agentGroupId: string, sessionId: string, msgId: string, text = 'hello'): void {
  const db = new Database(outboundDbPath(agentGroupId, sessionId));
  db.prepare(
    `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
     VALUES (?, datetime('now'), 'chat', 'telegram:123', 'telegram', ?)`,
  ).run(msgId, JSON.stringify({ text }));
  db.close();
}

beforeEach(async () => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  const db = await initTestDb();
  await runMigrations(db);
});

afterEach(async () => {
  await closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('deliverSessionMessages — concurrent invocations', () => {
  it('logs mailbox failures with session context and retries on the next poll', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    const err = new Error('mailbox unavailable');
    const sessionSpy = vi.spyOn(getAgentMailbox(), 'session').mockRejectedValueOnce(err);
    const logSpy = vi.spyOn(log, 'error').mockImplementation(() => {});

    try {
      await deliverSessionMessages(session);
      expect(logSpy).toHaveBeenCalledWith('Session mailbox delivery failed', {
        agentGroupId: 'ag-1',
        sessionId: session.id,
        err,
      });

      await deliverSessionMessages(session);
      expect(sessionSpy).toHaveBeenCalledTimes(2);
    } finally {
      sessionSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it('delivers a message exactly once when active and sweep polls overlap', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-1');

    const calls: string[] = [];
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, _kind, content) {
        calls.push(content);
        // Hold long enough that the second concurrent caller can race the
        // read-undelivered → markDelivered window.
        await new Promise((r) => setTimeout(r, 100));
        return 'plat-msg-1';
      },
    });

    // Two concurrent calls — simulating active (1s) and sweep (60s) polls
    // hitting the same running session at the same moment.
    await Promise.all([deliverSessionMessages(session), deliverSessionMessages(session)]);

    expect(calls).toHaveLength(1);
  });

  it('still delivers on a subsequent call after the first finishes', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-first');

    const calls: string[] = [];
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, _kind, content) {
        calls.push(content);
        return 'plat-msg-id';
      },
    });

    await deliverSessionMessages(session);
    expect(calls).toHaveLength(1);

    // Insert a second outbound message and deliver again — the lock from
    // the first call must have been released.
    insertOutbound('ag-1', session.id, 'out-second');
    await deliverSessionMessages(session);
    expect(calls).toHaveLength(2);
  });

  it('does not re-deliver when retried after a successful send (cleanup-after-send safety)', async () => {
    // If something post-send throws (e.g. outbox cleanup), the message has
    // still landed on the user's screen — the catch path must not trigger
    // a re-send. We simulate by having the adapter succeed on the first
    // call and recording how many times it's invoked across two attempts.
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-once');

    let callCount = 0;
    setDeliveryAdapter({
      async deliver() {
        callCount++;
        return 'plat-msg-id';
      },
    });

    await deliverSessionMessages(session);
    // Re-invoke — should be idempotent because the message is now in the
    // delivered table; the channel adapter must not be called again.
    await deliverSessionMessages(session);

    expect(callCount).toBe(1);
  });
});

describe('deliverSessionMessages — malformed row containment', () => {
  it('a row that fails strict parsing does not block the rest of the queue', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');

    // A non-integer seq fails parseOutboundRecord's strict integer check —
    // the adapter must fall back to a best-effort read instead of throwing
    // out of getDueMessages and starving every later message.
    const db = new Database(outboundDbPath('ag-1', session.id));
    db.prepare(
      `INSERT INTO messages_out (id, seq, timestamp, kind, platform_id, channel_type, content)
       VALUES ('out-bad', 3.5, datetime('now'), 'chat', 'telegram:123', 'telegram', ?)`,
    ).run(JSON.stringify({ text: 'weird row' }));
    db.close();
    insertOutbound('ag-1', session.id, 'out-good');

    const calls: string[] = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, content) {
        calls.push(content);
        return 'plat-msg';
      },
    });

    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    await deliverSessionMessages(session);
    expect(calls).toHaveLength(2);
    const delivered = await withMailboxSession('ag-1', session.id, (mailbox) => mailbox.getDeliveredIds());
    expect(delivered.has('out-good')).toBe(true);
    expect(delivered.has('out-bad')).toBe(true);

    expect(warn).toHaveBeenCalledTimes(1);
    await deliverSessionMessages(session);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

describe('deliverSessionMessages — retry and permanent failure', () => {
  it('retries on adapter failure and marks failed after MAX_DELIVERY_ATTEMPTS (3)', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-flaky');

    let callCount = 0;
    setDeliveryAdapter({
      async deliver() {
        callCount++;
        throw new Error('network timeout');
      },
    });

    // Attempt 1
    await deliverSessionMessages(session);
    expect(callCount).toBe(1);

    // Attempt 2
    await deliverSessionMessages(session);
    expect(callCount).toBe(2);

    // Attempt 3 — should mark as permanently failed
    await deliverSessionMessages(session);
    expect(callCount).toBe(3);

    // Attempt 4 — message is now in delivered (as failed), adapter not called
    await deliverSessionMessages(session);
    expect(callCount).toBe(3);

    // Verify the message is in the delivered table with 'failed' status
    const delivered = await withMailboxSession('ag-1', session.id, (mailbox) => mailbox.getDeliveredIds());
    expect(delivered.has('out-flaky')).toBe(true);
  });

  it('gives the adapter a delivery id of session and row id, the same on the retry, so a split reply can resume', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-split');

    const ids: Array<string | undefined> = [];
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, _kind, _content, _files, _instance, deliveryId) {
        ids.push(deliveryId);
        if (ids.length === 1) throw new Error('part 3 failed');
        return 'plat-msg-1';
      },
    });

    await deliverSessionMessages(session);
    await deliverSessionMessages(session);

    expect(ids).toEqual([`${session.id}:out-split`, `${session.id}:out-split`]);
  });

  it('does not acknowledge a message when no channel adapter is registered (#2995)', async () => {
    // Regression: the real bridge used to return undefined when the exact
    // adapter lookup missed, and drainSession marked the row delivered with
    // platform_message_id=NULL even though no send happened. The bridge must
    // throw so the row takes the normal retry → failed path. Uses the REAL
    // createChannelDeliveryAdapter with an empty registry — the state after
    // an adapter factory returns null (missing credentials) at startup.
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-offline');

    setDeliveryAdapter(createChannelDeliveryAdapter());

    // Attempt 1 — must NOT be acknowledged as delivered
    await deliverSessionMessages(session);
    expect(
      await withMailboxSession('ag-1', session.id, (mailbox) => mailbox.getDeliveredIds().has('out-offline')),
    ).toBe(false);

    // Attempts 2 and 3 — exhausts MAX_DELIVERY_ATTEMPTS
    await deliverSessionMessages(session);
    await deliverSessionMessages(session);

    // The row must end as status='failed', never 'delivered'
    const deliveryDb = new Database(inboundDbPath('ag-1', session.id), { readonly: true });
    const row = deliveryDb.prepare('SELECT * FROM delivered WHERE message_out_id = ?').get('out-offline') as
      { status: string; platform_message_id: string | null } | undefined;
    deliveryDb.close();
    expect(row).toBeDefined();
    expect(row!.status).toBe('failed');
    expect(row!.platform_message_id).toBeNull();
  });

  it('clears attempt counter on successful delivery', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-retry-ok');

    let callCount = 0;
    setDeliveryAdapter({
      async deliver() {
        callCount++;
        if (callCount === 1) throw new Error('transient');
        return 'plat-ok';
      },
    });

    // Attempt 1 — fails
    await deliverSessionMessages(session);
    expect(callCount).toBe(1);

    // Attempt 2 — succeeds
    await deliverSessionMessages(session);
    expect(callCount).toBe(2);

    // Attempt 3 — not called, message already delivered
    await deliverSessionMessages(session);
    expect(callCount).toBe(2);
  });
});

describe('deliverSessionMessages — a row given up on tells its sender', () => {
  afterEach(() => vi.restoreAllMocks());

  /** The failure notices in a session's inbound mailbox. */
  function notices(sessionId: string): Array<{ kind: string; trigger: number; content: Record<string, unknown> }> {
    const db = openInboundDb('ag-1', sessionId);
    const rows = db
      .prepare("SELECT kind, trigger, content FROM messages_in WHERE json_extract(content, '$.failureNotice') = 1")
      .all() as Array<{ kind: string; trigger: number; content: string }>;
    db.close();
    return rows.map((row) => ({ ...row, content: JSON.parse(row.content) }));
  }

  function deliveryStatus(sessionId: string, msgId: string): string | undefined {
    const db = openInboundDb('ag-1', sessionId);
    const row = db.prepare('SELECT status FROM delivered WHERE message_out_id = ?').get(msgId) as
      { status: string } | undefined;
    db.close();
    return row?.status;
  }

  /** Makes the next call of one mailbox method throw, once. */
  function failOnce(method: string): { mockRestore(): void } {
    const store = getAgentMailbox();
    const open = store.session.bind(store);
    let failNext = true;
    return vi.spyOn(store, 'session').mockImplementation(((key: never, action: (m: object) => unknown) =>
      open(key, (mailbox) =>
        action(
          new Proxy(mailbox, {
            get: (target, prop) =>
              prop === method && failNext
                ? () => {
                    failNext = false;
                    throw new Error('database is locked');
                  }
                : Reflect.get(target, prop),
          }),
        ),
      )) as never);
  }

  async function sessionWithFailingRow(msgId: string) {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, msgId, 'doomed');
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, content) {
        if (content.includes('doomed')) throw new Error('network timeout');
        return 'plat-ok';
      },
    });
    return session;
  }

  it('a delivery give-up leaves one notice that wakes nothing; a delivered row leaves none', async () => {
    const session = await sessionWithFailingRow('out-flaky');
    insertOutbound('ag-1', session.id, 'out-ok', 'fine');
    vi.spyOn(log, 'error').mockImplementation(() => {});

    for (let tick = 0; tick < 4; tick++) await deliverSessionMessages(session);

    expect(deliveryStatus(session.id, 'out-flaky')).toBe('failed');
    expect(deliveryStatus(session.id, 'out-ok')).toBe('delivered');
    expect(notices(session.id)).toEqual([
      {
        kind: 'chat',
        trigger: 0,
        content: expect.objectContaining({
          sender: 'system',
          text: expect.stringMatching(/"doomed" to telegram\/telegram:123.*attempts: 3.*network timeout/),
        }),
      },
    ]);
  });

  it('a give-up whose failed mark is not recorded leaves no notice until a later tick records it', async () => {
    const session = await sessionWithFailingRow('out-flaky');
    vi.spyOn(log, 'error').mockImplementation(() => {});
    await deliverSessionMessages(session);
    await deliverSessionMessages(session);

    const failing = failOnce('markDeliveryFailed');
    await deliverSessionMessages(session);
    failing.mockRestore();
    expect(notices(session.id)).toHaveLength(0);

    await deliverSessionMessages(session);
    expect(deliveryStatus(session.id, 'out-flaky')).toBe('failed');
    expect(notices(session.id)).toHaveLength(1);
  });

  it('a notice that cannot be written is logged once and the row stays failed', async () => {
    const session = await sessionWithFailingRow('out-flaky');
    vi.spyOn(log, 'error').mockImplementation(() => {});
    await deliverSessionMessages(session);
    await deliverSessionMessages(session);

    const failing = failOnce('insertMessage');
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    await deliverSessionMessages(session);
    failing.mockRestore();

    expect(deliveryStatus(session.id, 'out-flaky')).toBe('failed');
    expect(notices(session.id)).toHaveLength(0);
    expect(
      warn.mock.calls.filter(([message]) => message === 'Failed to tell the session a row was given up'),
    ).toHaveLength(1);
  });

  it('a row with no delivery adapter is marked failed at once and tells the sender', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-no-adapter');
    _resetDeliveryStateForTesting();
    vi.spyOn(log, 'error').mockImplementation(() => {});

    await deliverSessionMessages(session);

    expect(deliveryStatus(session.id, 'out-no-adapter')).toBe('failed');
    expect(notices(session.id)).toHaveLength(1);
  });

  it('a row with no route is marked failed at once and tells the sender', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    const db = new Database(outboundDbPath('ag-1', session.id));
    db.prepare(
      `INSERT INTO messages_out (id, timestamp, kind, content) VALUES ('out-no-route', datetime('now'), 'chat', ?)`,
    ).run(JSON.stringify({ text: 'nowhere' }));
    db.close();
    setDeliveryAdapter({ deliver: async () => 'plat-msg' });
    vi.spyOn(log, 'error').mockImplementation(() => {});

    await deliverSessionMessages(session);

    expect(deliveryStatus(session.id, 'out-no-route')).toBe('failed');
    expect(notices(session.id).map(({ content }) => content.text)).toEqual([
      expect.stringMatching(/^Not delivered: your message "nowhere" was given up/),
    ]);
  });

  it('a message to another agent is recorded under its inbox id; a malformed reaction is refused at once', async () => {
    await seedAgentAndChannel();
    await createAgentGroup({ id: 'ag-2', name: 'Peer', folder: 'peer', agent_provider: null, created_at: now() });
    await createDestination({
      agent_group_id: 'ag-1',
      local_name: 'peer',
      target_type: 'agent',
      target_id: 'ag-2',
      created_at: now(),
    });
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    const peer = (await resolveSession('ag-2', null, null, 'agent-shared')).session;
    const out = new Database(outboundDbPath('ag-1', session.id));
    const insert = out.prepare(
      `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
       VALUES (?, datetime('now'), 'chat', 'ag-2', 'agent', ?)`,
    );
    insert.run('out-text', JSON.stringify({ text: 'hello' }));
    insert.run('out-react', JSON.stringify({ operation: 'reaction', messageId: 'a2a-1766000000000-abc', emoji: '✅' }));
    out.close();
    setDeliveryAdapter({ deliver: async () => 'plat-msg' });
    vi.spyOn(log, 'error').mockImplementation(() => {});

    await deliverSessionMessages(session);

    const inbox = openInboundDb('ag-2', peer.id);
    const received = inbox.prepare('SELECT id FROM messages_in').all() as Array<{ id: string }>;
    inbox.close();
    expect(received).toHaveLength(1);
    const own = openInboundDb('ag-1', session.id);
    const recorded = own.prepare('SELECT platform_message_id FROM delivered WHERE message_out_id = ?').get('out-text');
    own.close();
    expect(recorded).toEqual({ platform_message_id: received[0].id });
    expect(deliveryStatus(session.id, 'out-react')).toBe('failed');
    expect(notices(session.id).map(({ content }) => content.text)).toEqual([
      expect.stringMatching(/^Not delivered: your reaction to agent\/ag-2 was given up \(attempts: 1, .*emoji name/),
    ]);
  });

  it('a host action given up is named by its action', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    registerDeliveryAction(
      'test_failing',
      async () => {
        throw new Error('build failed');
      },
      unguarded('test action'),
    );
    const db = new Database(outboundDbPath('ag-1', session.id));
    db.prepare(
      `INSERT INTO messages_out (id, timestamp, kind, content) VALUES ('out-action', datetime('now'), 'system', ?)`,
    ).run(JSON.stringify({ action: 'test_failing' }));
    db.close();
    setDeliveryAdapter({ deliver: async () => 'plat-msg' });
    vi.spyOn(log, 'error').mockImplementation(() => {});
    vi.spyOn(log, 'warn').mockImplementation(() => {});

    for (let tick = 0; tick < 3; tick++) await deliverSessionMessages(session);

    expect(notices(session.id).map(({ content }) => content.text)).toEqual([
      expect.stringMatching(/^Not delivered: a host action \(test_failing\) was given up/),
    ]);
  });

  it('a give-up for a session whose mailbox is gone re-creates nothing and leaves last_active alone', async () => {
    const session = await sessionWithFailingRow('out-flaky');
    vi.spyOn(log, 'error').mockImplementation(() => {});
    await deliverSessionMessages(session);
    await deliverSessionMessages(session);
    setDeliveryAdapter({
      async deliver() {
        await destroySessionMailbox('ag-1', session.id);
        throw new Error('network timeout');
      },
    });
    const lastActive = (await getSession(session.id))?.last_active;

    await deliverSessionMessages(session);

    expect(fs.existsSync(inboundDbPath('ag-1', session.id))).toBe(false);
    expect((await getSession(session.id))?.last_active).toBe(lastActive);
  });

  it('a give-up in a task session goes to its run log, not its inbound', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveTaskSession('ag-1', 'daily-digest-a1b2');
    insertOutbound('ag-1', session.id, 'out-flaky', 'doomed');
    setDeliveryAdapter({
      async deliver() {
        throw new Error('network timeout');
      },
    });
    vi.spyOn(log, 'error').mockImplementation(() => {});
    vi.spyOn(log, 'warn').mockImplementation(() => {});

    for (let tick = 0; tick < 3; tick++) await deliverSessionMessages(session);

    expect(notices(session.id)).toHaveLength(0);
    expect(fs.readFileSync(`${TEST_DIR}/groups/test-agent/tasks/daily-digest-a1b2.md`, 'utf8')).toMatch(
      /— Not delivered: your message "doomed" to telegram\/telegram:123/,
    );
  });

  it('a give-up in the legacy shared task session is logged and writes no row', async () => {
    const session = await sessionWithFailingRow('out-flaky');
    const shared = { ...session, messaging_group_id: null, thread_id: 'system:tasks' };
    vi.spyOn(log, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});

    for (let tick = 0; tick < 3; tick++) await deliverSessionMessages(shared);

    expect(notices(session.id)).toHaveLength(0);
    expect(warn.mock.calls.filter(([message]) => message === 'Give-up in the shared task thread, logged only')).toEqual(
      [
        [
          expect.any(String),
          expect.objectContaining({ text: expect.stringMatching(/^Not delivered: your message "doomed"/) }),
        ],
      ],
    );
  });

  it('a row with no text is named by what it was, and an excerpt never splits a character', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    const db = new Database(outboundDbPath('ag-1', session.id));
    const insert = db.prepare(
      `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
       VALUES (?, datetime('now'), 'chat', 'telegram:123', 'telegram', ?)`,
    );
    insert.run('out-reaction', JSON.stringify({ operation: 'reaction', messageId: 'p1', emoji: '👍' }));
    insert.run('out-file', JSON.stringify({ text: '', files: ['a.txt'] }));
    insert.run('out-long', JSON.stringify({ text: `${'a'.repeat(59)}😀 and more` }));
    db.close();
    _resetDeliveryStateForTesting();
    vi.spyOn(log, 'error').mockImplementation(() => {});

    await deliverSessionMessages(session);

    const texts = notices(session.id).map(({ content }) => String(content.text));
    expect(texts).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^Not delivered: your reaction to telegram/),
        expect.stringMatching(/^Not delivered: your message to telegram/),
        expect.stringMatching(new RegExp(`^Not delivered: your message "${'a'.repeat(59)}😀" to telegram`)),
      ]),
    );
  });

  it("carries the runner's failure-notice field", () => {
    const runner = fs.readFileSync(path.join(process.cwd(), 'container/agent-runner/src/formatter.ts'), 'utf-8');
    const field = runner.match(/const FAILURE_NOTICE_FIELD = '([^']+)'/)?.[1] ?? 'missing';
    expect(JSON.parse(failureNotice('ag-1', 'x').content)[field]).toBe(true);
    expect(isFailureNotice(JSON.stringify({ [field]: true }))).toBe(true);
  });
});

describe('deliverSessionMessages — a split reply through the real bridge', () => {
  // Three parts under a limit of 12: each paragraph fits, no two fit together.
  const TEXT = 'first part\n\nsecond part\n\nthird part';

  /** Starts a real Chat SDK bridge as the telegram channel, over a fake platform that records each post. */
  async function startSplitChannel(): Promise<{ posts: string[] }> {
    const posts: string[] = [];
    const adapter = {
      name: 'telegram',
      initialize: async () => {},
      postMessage: async (threadId: string, message: AdapterPostableMessage): Promise<RawMessage<unknown>> => {
        posts.push((message as { markdown: string }).markdown);
        return { id: `plat-${posts.length}`, threadId, raw: {} };
      },
    } as unknown as Adapter;
    registerChannelAdapter('telegram', {
      factory: () => createChatSdkBridge({ adapter, supportsThreads: false, maxTextLength: 12 }),
    });
    await initChannelAdapters(() => ({
      onInbound: () => {},
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction: () => {},
    }));
    setDeliveryAdapter(createChannelDeliveryAdapter());
    return { posts };
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    await teardownChannelAdapters();
  });

  it('two sessions whose outbound rows share an id each post their whole reply', async () => {
    // A row id is unique only within one session's mailbox.
    await seedAgentAndChannel();
    await createAgentGroup({
      id: 'ag-2',
      name: 'Second Agent',
      folder: 'second-agent',
      agent_provider: null,
      created_at: now(),
    });
    const { session: first } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    const { session: second } = await resolveSession('ag-2', 'mg-1', null, 'shared');
    insertOutbound('ag-1', first.id, 'out-same', TEXT);
    insertOutbound('ag-2', second.id, 'out-same', TEXT);
    const { posts } = await startSplitChannel();

    await deliverSessionMessages(first);
    await deliverSessionMessages(second);

    const parts = ['first part', 'second part', 'third part'];
    expect(posts).toEqual([...parts, ...parts]);
  });

  it('a failed delivery ack after every part landed: the retry posts nothing more and acks with part 1 id', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-ack', TEXT);
    const { posts } = await startSplitChannel();

    // The host's own ack, markDelivered, fails once after the send succeeded.
    const store = getAgentMailbox();
    const openSession = store.session.bind(store);
    let ackFailures = 1;
    vi.spyOn(store, 'session').mockImplementation((key, action) =>
      openSession(key, (mailbox) =>
        action({
          ...mailbox,
          markDelivered: (id, platformId) => {
            if (ackFailures-- > 0) throw new Error('ack failed');
            return mailbox.markDelivered(id, platformId);
          },
        }),
      ),
    );

    await deliverSessionMessages(session);
    expect(posts).toEqual(['first part', 'second part', 'third part']);
    expect(await withMailboxSession('ag-1', session.id, (mailbox) => mailbox.getDeliveredIds().has('out-ack'))).toBe(
      false,
    );

    await deliverSessionMessages(session);
    expect(posts).toEqual(['first part', 'second part', 'third part']);
    const deliveryDb = new Database(inboundDbPath('ag-1', session.id), { readonly: true });
    const row = deliveryDb.prepare('SELECT * FROM delivered WHERE message_out_id = ?').get('out-ack') as
      { status: string; platform_message_id: string | null } | undefined;
    deliveryDb.close();
    expect(row).toMatchObject({ status: 'delivered', platform_message_id: 'plat-1' });
  });
});

describe('deliverSessionMessages — instance resolution', () => {
  it('delivers via the origin session instance when sibling rows share (channel_type, platform_id)', async () => {
    await createAgentGroup({
      id: 'ag-1',
      name: 'Test Agent',
      folder: 'test-agent',
      agent_provider: null,
      created_at: now(),
    });
    // Two instances own the same chat address. The named row sorts before
    // 'slack', so a plain by-platform lookup (default-instance-first) would
    // pick mg-default — only origin-session preference selects mg-tester.
    await createMessagingGroup({
      id: 'mg-default',
      channel_type: 'slack',
      platform_id: 'slack:C1',
      name: 'Default',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
    await createMessagingGroup({
      id: 'mg-tester',
      channel_type: 'slack',
      platform_id: 'slack:C1',
      instance: 'alpha-tester',
      name: 'Tester',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: now(),
    });

    const { session } = await resolveSession('ag-1', 'mg-tester', null, 'shared');
    const db = new Database(outboundDbPath('ag-1', session.id));
    db.prepare(
      `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
       VALUES ('out-inst', datetime('now'), 'chat', 'slack:C1', 'slack', ?)`,
    ).run(JSON.stringify({ text: 'hi' }));
    db.close();

    const instances: Array<string | undefined> = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, _content, _files, instance) {
        instances.push(instance);
        return 'plat-1';
      },
    });

    await deliverSessionMessages(session);
    expect(instances).toEqual(['alpha-tester']);
  });

  it('default session passes the backfilled default instance (= channel_type)', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-default-inst');

    const instances: Array<string | undefined> = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, _content, _files, instance) {
        instances.push(instance);
        return 'plat-2';
      },
    });

    await deliverSessionMessages(session);
    expect(instances).toEqual(['telegram']);
  });
});

describe('deliverSessionMessages — permission check', () => {
  it('rejects delivery to an unauthorized channel destination', async () => {
    await seedAgentAndChannel();

    // Create a second messaging group that the agent is NOT wired to
    await createMessagingGroup({
      id: 'mg-2',
      channel_type: 'discord',
      platform_id: 'discord:456',
      name: 'Unauthorized Chat',
      is_group: 0,
      unknown_sender_policy: 'public',
      created_at: now(),
    });

    // Session is on mg-1 (telegram)
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');

    // Insert an outbound message targeting mg-2 (discord) — not the origin chat
    const outDb = new Database(outboundDbPath('ag-1', session.id));
    outDb
      .prepare(
        `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
       VALUES (?, datetime('now'), 'chat', 'discord:456', 'discord', ?)`,
      )
      .run('out-unauth', JSON.stringify({ text: 'sneaky' }));
    outDb.close();

    const calls: string[] = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, content) {
        calls.push(content);
        return 'plat-msg';
      },
    });

    // Deliver 3 times to exhaust retries
    await deliverSessionMessages(session);
    await deliverSessionMessages(session);
    await deliverSessionMessages(session);

    // Adapter never called — permission check throws before reaching it
    expect(calls).toHaveLength(0);

    // Message is marked as permanently failed
    const delivered = await withMailboxSession('ag-1', session.id, (mailbox) => mailbox.getDeliveredIds());
    expect(delivered.has('out-unauth')).toBe(true);
  });

  it("authorizes and delivers via the sender's own instance when sibling instances share a platform address", async () => {
    await seedAgentAndChannel();

    // Two sibling messaging groups share one physical channel address but
    // belong to different adapter instances (e.g. two bot identities in the
    // same multi-bot room). "alpha" sorts before "zulu" lexically, so a
    // plain by-platform lookup with no instance hint would pick "alpha" —
    // the wrong sibling for this sender.
    await createMessagingGroup({
      id: 'mg-sib-alpha',
      channel_type: 'discord',
      platform_id: 'discord:999',
      instance: 'alpha',
      name: 'Shared Room',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
    await createMessagingGroup({
      id: 'mg-sib-zulu',
      channel_type: 'discord',
      platform_id: 'discord:999',
      instance: 'zulu',
      name: 'Shared Room',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: now(),
    });

    // The sender is only authorized against its own ("zulu") sibling.
    await createDestination({
      agent_group_id: 'ag-1',
      local_name: 'room',
      target_type: 'channel',
      target_id: 'mg-sib-zulu',
      created_at: now(),
    });

    // Session origin is mg-1 (telegram) — not the shared room, so the
    // origin-session shortcut doesn't apply here.
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');

    const outDb = new Database(outboundDbPath('ag-1', session.id));
    outDb
      .prepare(
        `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
       VALUES (?, datetime('now'), 'chat', 'discord:999', 'discord', ?)`,
      )
      .run('out-shared-room', JSON.stringify({ text: 'hello room' }));
    outDb.close();

    const calls: Array<{ content: string; instance: string | undefined }> = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, content, _files, instance) {
        calls.push({ content, instance });
        return 'plat-room';
      },
    });

    await deliverSessionMessages(session);

    // Delivered exactly once, through the sender's own ("zulu") instance —
    // not the lexically-first ("alpha") sibling.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.instance).toBe('zulu');

    const inDb = openInboundDb('ag-1', session.id);
    const delivered = getDeliveredIds(inDb);
    inDb.close();
    expect(delivered.has('out-shared-room')).toBe(true);
  });

  it('still authorizes and delivers an ordinary single-instance non-origin channel destination', async () => {
    await seedAgentAndChannel();

    // A second, single-instance channel the agent is legitimately wired to
    // (the common case: broadcasting from a DM session to a wired channel —
    // no sibling instances, no ambiguity, exactly one row for this address).
    await createMessagingGroup({
      id: 'mg-broadcast',
      channel_type: 'discord',
      platform_id: 'discord:789',
      name: 'Team Channel',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
    await createDestination({
      agent_group_id: 'ag-1',
      local_name: 'team-channel',
      target_type: 'channel',
      target_id: 'mg-broadcast',
      created_at: now(),
    });

    // Session is on mg-1 (telegram) — not the origin of the broadcast target.
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');

    const outDb = new Database(outboundDbPath('ag-1', session.id));
    outDb
      .prepare(
        `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
       VALUES (?, datetime('now'), 'chat', 'discord:789', 'discord', ?)`,
      )
      .run('out-broadcast', JSON.stringify({ text: 'status update' }));
    outDb.close();

    const calls: Array<{ content: string; instance: string | undefined }> = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, content, _files, instance) {
        calls.push({ content, instance });
        return 'plat-broadcast';
      },
    });

    await deliverSessionMessages(session);

    // Unaffected by the destination-preferring resolution: single-instance
    // installs have exactly one row per address, so behavior is unchanged —
    // delivered once, through the channel's (default) instance.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.instance).toBe('discord');

    const inDb = openInboundDb('ag-1', session.id);
    const delivered = getDeliveredIds(inDb);
    inDb.close();
    expect(delivered.has('out-broadcast')).toBe(true);
  });
});

describe('deliverSessionMessages — task_log rows (one-door task delivery)', () => {
  it('appends to the series run log and never calls the adapter', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveTaskSession('ag-1', 'daily-digest-a1b2');

    const db = new Database(outboundDbPath('ag-1', session.id));
    db.prepare(
      `INSERT INTO messages_out (id, timestamp, kind, content)
       VALUES ('log-1', datetime('now'), 'task_log', ?)`,
    ).run(JSON.stringify({ text: 'checked feeds; nothing new' }));
    db.close();

    const calls: string[] = [];
    setDeliveryAdapter({
      async deliver(_c, _p, _t, _k, content) {
        calls.push(content);
        return 'pm';
      },
    });
    await deliverSessionMessages(session);

    expect(calls).toHaveLength(0); // a run-log line is not a delivery
    const logFile = `${TEST_DIR}/groups/test-agent/tasks/daily-digest-a1b2.md`;
    expect(fs.existsSync(logFile)).toBe(true);
    const line = fs.readFileSync(logFile, 'utf8').trim();
    expect(line).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} — checked feeds; nothing new$/);
    // Marked delivered — the row is not retried.
    const delivered = await withMailboxSession('ag-1', session.id, (mailbox) => mailbox.getDeliveredIds());
    expect(delivered.has('log-1')).toBe(true);
  });
});

describe('deliverSessionMessages — batch preview hooks', () => {
  it('hooks see the whole undelivered batch before row processing; a throwing hook never breaks delivery', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'bp-1');
    insertOutbound('ag-1', session.id, 'bp-2');

    const seen: Array<{ kinds: string[]; sessionId: string }> = [];
    registerDeliveryBatchPreview((batch, s) => {
      seen.push({ kinds: batch.map((m) => m.kind), sessionId: s.id });
    });
    registerDeliveryBatchPreview(() => {
      throw new Error('hook exploded');
    });

    const sent: string[] = [];
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, _kind, content) {
        sent.push(content);
        return undefined;
      },
    });

    await deliverSessionMessages(session);

    expect(seen.length).toBe(1);
    expect(seen[0].kinds).toEqual(['chat', 'chat']);
    expect(seen[0].sessionId).toBe(session.id);
    expect(sent.length).toBe(2); // the throwing hook did not block delivery
  });
});

describe('deliverSessionMessages — post-delivery hooks', () => {
  function insertOutboundRow(
    agentGroupId: string,
    sessionId: string,
    msgId: string,
    kind: string,
    timestamp: string,
    content: Record<string, unknown> = { text: 'hello' },
  ): void {
    const db = new Database(outboundDbPath(agentGroupId, sessionId));
    db.prepare(
      `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
       VALUES (?, ?, ?, 'telegram:123', 'telegram', ?)`,
    ).run(msgId, timestamp, kind, JSON.stringify(content));
    db.close();
  }

  function passthroughAdapter(): void {
    setDeliveryAdapter({
      async deliver() {
        return 'pm';
      },
    });
  }

  it('fires only for user-facing kinds — system and task_log rows are skipped', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    // Unknown system action: handled internally, marked delivered, no hook.
    insertOutboundRow('ag-1', session.id, 'pd-sys', 'system', '2026-01-01T00:00:01.000Z', { action: 'nope' });
    // task_log outside a task session: ignored + marked delivered, no hook.
    insertOutboundRow('ag-1', session.id, 'pd-log', 'task_log', '2026-01-01T00:00:02.000Z', { text: 'log line' });
    insertOutboundRow('ag-1', session.id, 'pd-chat', 'chat', '2026-01-01T00:00:03.000Z');

    const seen: string[] = [];
    registerPostDeliveryHook((msg) => {
      if (msg.id.startsWith('pd-')) seen.push(msg.id);
    });
    passthroughAdapter();

    await deliverSessionMessages(session);

    expect(seen).toEqual(['pd-chat']);
    // All three rows were still marked delivered.
    const delivered = getDeliveredIds(openInboundDb('ag-1', session.id));
    expect(delivered.has('pd-sys')).toBe(true);
    expect(delivered.has('pd-log')).toBe(true);
    expect(delivered.has('pd-chat')).toBe(true);
  });

  it('firstDelivery is true exactly on the first delivered row of a fresh session', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutboundRow('ag-1', session.id, 'fd-1', 'chat', '2026-01-01T00:00:01.000Z');
    insertOutboundRow('ag-1', session.id, 'fd-2', 'chat', '2026-01-01T00:00:02.000Z');

    const seen: Array<{ id: string; firstDelivery: boolean; sessionId: string }> = [];
    registerPostDeliveryHook((msg, s, info) => {
      if (msg.id.startsWith('fd-')) seen.push({ id: msg.id, firstDelivery: info.firstDelivery, sessionId: s.id });
    });
    passthroughAdapter();

    await deliverSessionMessages(session);
    expect(seen).toEqual([
      { id: 'fd-1', firstDelivery: true, sessionId: session.id },
      { id: 'fd-2', firstDelivery: false, sessionId: session.id },
    ]);

    // A later drain of the same session never reports firstDelivery again.
    insertOutboundRow('ag-1', session.id, 'fd-3', 'chat', '2026-01-01T00:00:03.000Z');
    await deliverSessionMessages(session);
    expect(seen[2]).toEqual({ id: 'fd-3', firstDelivery: false, sessionId: session.id });
  });

  it('a throwing hook never breaks delivery or markDelivered', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutboundRow('ag-1', session.id, 'th-1', 'chat', '2026-01-01T00:00:01.000Z');
    insertOutboundRow('ag-1', session.id, 'th-2', 'chat', '2026-01-01T00:00:02.000Z');

    registerPostDeliveryHook(() => {
      throw new Error('hook exploded');
    });
    // A hook registered after the throwing one still runs.
    const after: string[] = [];
    registerPostDeliveryHook((msg) => {
      if (msg.id.startsWith('th-')) after.push(msg.id);
    });

    const sent: string[] = [];
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, _kind, content) {
        sent.push(content);
        return 'pm';
      },
    });

    await deliverSessionMessages(session);

    expect(sent).toHaveLength(2); // the throwing hook did not block delivery
    expect(after).toEqual(['th-1', 'th-2']);
    const delivered = getDeliveredIds(openInboundDb('ag-1', session.id));
    expect(delivered.has('th-1')).toBe(true);
    expect(delivered.has('th-2')).toBe(true);
  });
});

describe('deliverSessionMessages — agent questions', () => {
  const card = { type: 'ask_question', title: 'Pick', question: 'Which?', options: ['A'] };
  let sent: unknown[];
  let session: Awaited<ReturnType<typeof resolveSession>>['session'];

  beforeEach(async () => {
    await seedAgentAndChannel();
    ({ session } = await resolveSession('ag-1', 'mg-1', null, 'shared'));
    sent = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, content) {
        sent.push(JSON.parse(content));
        return 'plat-q';
      },
    });
  });

  function post(rowId: string, content: unknown): void {
    const db = new Database(outboundDbPath('ag-1', session.id));
    db.prepare(
      `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
       VALUES (?, datetime('now'), 'chat-sdk', 'telegram:123', 'telegram', ?)`,
    ).run(rowId, JSON.stringify(content));
    db.close();
  }

  function failedIds(): unknown[] {
    const db = openInboundDb('ag-1', session.id);
    const ids = db.prepare("SELECT message_out_id FROM delivered WHERE status = 'failed'").pluck().all();
    db.close();
    return ids;
  }

  const storeQuestion = (id: string, sessionId: string, messageOutId: string) =>
    createPendingQuestion({
      question_id: id,
      session_id: sessionId,
      message_out_id: messageOutId,
      platform_id: 'telegram:123',
      channel_type: 'telegram',
      thread_id: null,
      title: 'Stored earlier',
      options: [],
      created_at: now(),
    });

  it('marks an ask_question row as fromAgent and leaves other rows unchanged', async () => {
    const question = { ...card, questionId: 'msg-1-a' };
    post('msg-1-a', question);
    insertOutbound('ag-1', session.id, 'out-text');

    await deliverSessionMessages(session);
    expect(sent).toContainEqual({ ...question, fromAgent: true });
    expect(sent).toContainEqual({ text: 'hello' });
    // The body is stored too, so the answered card can keep it.
    expect((await getPendingQuestion('msg-1-a'))?.question).toBe('Which?');
  });

  const approval = { title: 'Approve?', question: '', options_json: '[]', created_at: now() };
  const request = { ...approval, agent_group_id: 'ag-1', original_message: '{}', approver_user_id: 'telegram:owner' };
  const seedApproval = (id: string) =>
    createPendingApproval({ ...approval, approval_id: id, request_id: id, action: 'install_packages', payload: '{}' });
  async function seedChatRequest(id: string): Promise<void> {
    await createMessagingGroup({
      id,
      channel_type: 'telegram',
      platform_id: 'telegram:new',
      name: null,
      is_group: 1,
      unknown_sender_policy: 'strict',
      created_at: now(),
    });
    await createPendingChannelApproval({ ...request, messaging_group_id: id });
  }
  const seedSenderRequest = (id: string) =>
    createPendingSenderApproval({
      ...request,
      id,
      messaging_group_id: 'mg-1',
      sender_identity: 'telegram:new',
      sender_name: null,
    });

  /** One id of every kind an approval is stored under, as each is made. */
  const approvals: Array<[string, (id: string) => Promise<unknown>]> = [
    ['appr-1797000000000-a1b2c3', seedApproval],
    ['ga-0123456789abcdef0123', seedApproval],
    ['nsa-1797000000000-a1b2c3', seedSenderRequest],
    ['mg-1797000000000-a1b2c3', seedChatRequest],
    ['3f2b8c1e-5d4a-4c7b-9e6f-0a1b2c3d4e5f', seedChatRequest],
  ];

  it.each(approvals)('refuses a card that names the pending approval %s, which stays pending', async (id, seed) => {
    await seed(id);
    // Both row ids are the seat's choice as well. The bridge cuts a button's id at the first colon.
    for (const questionId of [id, `${id}:x`]) post(questionId, { ...card, questionId });

    await deliverSessionMessages(session);
    expect(sent).toEqual([]);
    expect(failedIds()).toEqual([id, `${id}:x`]);
    expect((await getAskQuestionRender(id))?.title).toBe('Approve?');
  });

  it.each([
    ["another row's id", 'msg-1-a', 'msg-2-b'],
    ['a number', '5', 5],
    ['a line break at the end', 'msg-1-a\n', 'msg-1-a\n'],
    ['no id', 'msg-1-a', undefined],
  ])('refuses a card with %s', async (_, rowId, questionId) => {
    post(rowId, { ...card, questionId });
    await deliverSessionMessages(session);
    expect(sent).toEqual([]);
    expect(failedIds()).toEqual([rowId]);
  });

  it('refuses a bad id when no question can be stored', async () => {
    await getDb().exec('DROP TABLE pending_questions');
    post('appr-1', { ...card, questionId: 'appr-1' });
    await deliverSessionMessages(session);
    expect(sent).toEqual([]);
  });

  it('refuses a card whose id is stored for another session or another message', async () => {
    const { session: other } = await resolveSession('ag-1', 'mg-1', 'thread-2', 'per-thread');
    await storeQuestion('msg-1-a', other.id, 'msg-1-a');
    await storeQuestion('msg-2-b', session.id, 'out-old');
    post('msg-1-a', { ...card, questionId: 'msg-1-a' });
    post('msg-2-b', { ...card, questionId: 'msg-2-b' });

    await deliverSessionMessages(session);
    expect(sent).toEqual([]);
    expect(failedIds()).toEqual(['msg-1-a', 'msg-2-b']);
    expect((await getPendingQuestion('msg-1-a'))?.title).toBe('Stored earlier');
  });

  it('sends the same card again after a failed send', async () => {
    let attempts = 0;
    setDeliveryAdapter({
      async deliver() {
        if (++attempts === 1) throw new Error('platform down');
        return 'plat-q';
      },
    });
    post('msg-1-a', { ...card, questionId: 'msg-1-a' });
    await deliverSessionMessages(session);
    await deliverSessionMessages(session);
    expect(attempts).toBe(2);
    expect(failedIds()).toEqual([]);
  });

  it('tells a question id from every approval id', () => {
    // As ask_user_question makes it; its own test in the container pins the same shape.
    expect('msg-1797000000000-a1b2c3').toMatch(QUESTION_ID);
    for (const [id] of approvals) expect(id).not.toMatch(QUESTION_ID);
  });
});
