/**
 * requestApproval delivery-failure cleanup, the card length limit, which
 * thread the card joins, and the pending and per-day card caps.
 *
 * requestApproval records the pending_approvals row before delivering the
 * card to the single picked approver. If that delivery throws, the row used
 * to linger forever as an approval nobody ever saw (and so nobody could
 * act on). These tests pin the fix: a failed delivery removes the
 * just-created row and notifies the requesting agent; a successful delivery
 * keeps it. The card joins the requester's thread only when it lands in the
 * requester's own chat.
 *
 * Setup mirrors reason-capture.test.ts: real central DB, fake delivery
 * adapter, writeSessionMessage mocked to read back agent-facing text.
 */
import * as fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CardTooLongError, MAX_CARD_QUESTION_LENGTH } from '../../channels/ask-question.js';
import { initTestDb, closeDb, runMigrations } from '../../db/index.js';
import { createAgentGroup } from '../../db/agent-groups.js';
import { createMessagingGroup } from '../../db/messaging-groups.js';
import {
  createPendingApproval,
  createSession,
  deletePendingApproval,
  getPendingApprovalsByAction,
  markApprovalAwaitingReason,
  transitionPendingApprovalStatus,
} from '../../db/sessions.js';
import { setDeliveryAdapter, type ChannelDeliveryAdapter } from '../../delivery.js';
import { GATEWAY_APPROVAL_ACTION } from '../../gateway-approval-coordinator.js';
import { log } from '../../log.js';
import { writeSessionMessage } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { upsertUser } from '../permissions/db/users.js';
import { upsertUserDm } from '../permissions/db/user-dms.js';
import { grantRole } from '../permissions/db/user-roles.js';
import { CARDS_PER_DAY, PENDING_CARDS_PER_GROUP, requestApproval, resetApprovalCounts } from './primitive.js';

vi.mock('../../container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual('../../config.js');
  return {
    ...actual,
    DATA_DIR: `${process.env.TEST_TMP}/nanoclaw-test-approval-primitive`,
    // A zone off UTC, so the day cap's local midnight differs from the UTC date change.
    TIMEZONE: 'America/Los_Angeles',
  };
});

vi.mock('../../session-manager.js', async () => {
  const actual = await vi.importActual<typeof import('../../session-manager.js')>('../../session-manager.js');
  return { ...actual, writeSessionMessage: vi.fn() };
});

const TEST_DIR = `${process.env.TEST_TMP}/nanoclaw-test-approval-primitive`;
const DM_CHANNEL = 'slack';
const DM_PLATFORM = 'D-admin-1';

function now(): string {
  return new Date().toISOString();
}

let session: Session;

beforeEach(async () => {
  vi.clearAllMocks();
  resetApprovalCounts();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  const db = await initTestDb();
  await runMigrations(db);

  await createAgentGroup({ id: 'ag-1', name: 'Agent', folder: 'agent', agent_provider: null, created_at: now() });
  session = {
    id: 'sess-1',
    agent_group_id: 'ag-1',
    messaging_group_id: null,
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'stopped',
    last_active: now(),
    created_at: now(),
  };
  await createSession(session);

  // Authorized approver + a cached DM so ensureUserDm resolves without a
  // platform openDM call.
  await upsertUser({ id: 'slack:admin-1', kind: 'slack', display_name: 'Admin', created_at: now() });
  await grantRole({
    user_id: 'slack:admin-1',
    role: 'owner',
    agent_group_id: null,
    granted_by: null,
    granted_at: now(),
  });
  await createMessagingGroup({
    id: 'mg-dm-1',
    channel_type: DM_CHANNEL,
    platform_id: DM_PLATFORM,
    name: 'Admin DM',
    is_group: 0,
    unknown_sender_policy: 'strict',
    created_at: now(),
  });
  await upsertUserDm({
    user_id: 'slack:admin-1',
    channel_type: DM_CHANNEL,
    messaging_group_id: 'mg-dm-1',
    resolved_at: now(),
  });
});

afterEach(async () => {
  await closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

/** The text of the most recent agent-facing note written via writeSessionMessage. */
function lastNotifyText(): string | undefined {
  const call = vi.mocked(writeSessionMessage).mock.calls.at(-1);
  if (!call) return undefined;
  return (JSON.parse(call[2].content) as { text: string }).text;
}

describe('requestApproval delivery failure', () => {
  it('removes the pending approval row and notifies the agent when delivery throws', async () => {
    const failingAdapter: ChannelDeliveryAdapter = {
      async deliver() {
        throw new Error('platform down');
      },
    };
    setDeliveryAdapter(failingAdapter);

    await requestApproval({
      session,
      agentName: 'Agent',
      action: 'test_action',
      payload: { key: 'value' },
      title: 'Test Approval',
      question: 'Approve the thing?',
    });

    // No orphan: the row created before the delivery attempt is gone.
    expect(await getPendingApprovalsByAction('test_action')).toHaveLength(0);
    expect(lastNotifyText()).toMatch(/test_action failed: could not deliver/);
  });

  it('keeps the pending approval row when delivery succeeds', async () => {
    const okAdapter: ChannelDeliveryAdapter = {
      async deliver() {
        return 'pm-1';
      },
    };
    setDeliveryAdapter(okAdapter);

    await requestApproval({
      session,
      agentName: 'Agent',
      action: 'test_action',
      payload: { key: 'value' },
      title: 'Test Approval',
      question: 'Approve the thing?',
    });

    expect(await getPendingApprovalsByAction('test_action')).toHaveLength(1);
    expect(vi.mocked(writeSessionMessage)).not.toHaveBeenCalled();
  });
});

describe('requestApproval card length', () => {
  it('refuses a question too long to show in full: no row, no card, the agent is told why', async () => {
    const deliver = vi.fn().mockResolvedValue('pm-1');
    setDeliveryAdapter({ deliver });

    await requestApproval({
      session,
      agentName: 'Agent',
      action: 'test_action',
      payload: {},
      title: 'Test Approval',
      question: 'x'.repeat(MAX_CARD_QUESTION_LENGTH + 1),
    });

    expect(deliver).not.toHaveBeenCalled();
    expect(await getPendingApprovalsByAction('test_action')).toHaveLength(0);
    expect(lastNotifyText()).toMatch(/test_action failed: the request is too long to show in full/);
  });

  it('tells the agent why when the channel refuses the card as too long', async () => {
    setDeliveryAdapter({
      async deliver() {
        throw new CardTooLongError('the request is too long to show in full on a card (1200 characters, limit 1000)');
      },
    });

    await requestApproval({
      session,
      agentName: 'Agent',
      action: 'test_action',
      payload: {},
      title: 'Test Approval',
      question: 'Approve the thing?',
    });

    expect(await getPendingApprovalsByAction('test_action')).toHaveLength(0);
    expect(lastNotifyText()).toBe(
      'test_action failed: the request is too long to show in full on a card (1200 characters, limit 1000). Shorten the request and try again.',
    );
  });

  it('cards a title plus question right at the limit', async () => {
    const deliver = vi.fn().mockResolvedValue('pm-1');
    setDeliveryAdapter({ deliver });

    await requestApproval({
      session,
      agentName: 'Agent',
      action: 'test_action',
      payload: {},
      title: 'Test Approval',
      question: 'x'.repeat(MAX_CARD_QUESTION_LENGTH - 'Test Approval'.length),
    });

    expect(deliver).toHaveBeenCalledTimes(1);
    expect(await getPendingApprovalsByAction('test_action')).toHaveLength(1);
  });
});

describe('requestApproval card thread', () => {
  /** Request an approval from a session in `messagingGroupId`/`threadId`; return the card's thread. */
  async function cardThreadFor(messagingGroupId: string | null, threadId: string | null): Promise<string | null> {
    const threads: Array<string | null> = [];
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, threadIdArg) {
        threads.push(threadIdArg);
        return 'pm-1';
      },
    });
    const requester: Session = {
      ...session,
      id: 'sess-thread',
      messaging_group_id: messagingGroupId,
      thread_id: threadId,
    };
    await createSession(requester);

    await requestApproval({
      session: requester,
      agentName: 'Agent',
      action: 'test_action',
      payload: {},
      title: 'Test Approval',
      question: 'Approve the thing?',
    });

    expect(threads).toHaveLength(1);
    return threads[0];
  }

  it("posts in the requester's thread when the card lands in the requester's own chat", async () => {
    expect(await cardThreadFor('mg-dm-1', 'thread-1')).toBe('thread-1');
  });

  it("posts at the top level of the approver's DM when the request came from another chat", async () => {
    await createMessagingGroup({
      id: 'mg-origin',
      channel_type: DM_CHANNEL,
      platform_id: 'C-team',
      name: 'Team channel',
      is_group: 1,
      unknown_sender_policy: 'strict',
      created_at: now(),
    });
    expect(await cardThreadFor('mg-origin', 'thread-1')).toBeNull();
  });

  it('posts at the top level when the session has no thread', async () => {
    expect(await cardThreadFor('mg-dm-1', null)).toBeNull();
  });
});

describe('requestApproval caps', () => {
  let deliver: ReturnType<typeof vi.fn<ChannelDeliveryAdapter['deliver']>>;
  let session2: Session;

  beforeEach(async () => {
    deliver = vi.fn<ChannelDeliveryAdapter['deliver']>().mockResolvedValue('pm-1');
    setDeliveryAdapter({ deliver });
    session2 = { ...session, id: 'sess-2' };
    await createSession(session2);
  });

  function request(from: Session = session) {
    return requestApproval({
      session: from,
      agentName: 'Agent',
      action: 'test_action',
      payload: {},
      title: 'Test Approval',
      question: 'Approve the thing?',
    });
  }

  /** Notes written into one session's inbound. */
  function notesTo(sessionId: string): string[] {
    return vi
      .mocked(writeSessionMessage)
      .mock.calls.filter((call) => call[1] === sessionId)
      .map((call) => (JSON.parse(call[2].content) as { text: string }).text);
  }

  async function answerAll(): Promise<void> {
    for (const row of await getPendingApprovalsByAction('test_action')) await deletePendingApproval(row.approval_id);
  }

  it("counts a group's open cards across its sessions, notes each session once, and frees a slot per answer", async () => {
    // Another group's open card takes none of this group's slots, nor do its gateway cards (capped on their own).
    await createAgentGroup({ id: 'ag-2', name: 'Other', folder: 'other', agent_provider: null, created_at: now() });
    await createSession({ ...session, id: 'sess-other', agent_group_id: 'ag-2' });
    expect(await request({ ...session, id: 'sess-other', agent_group_id: 'ag-2' })).toEqual({ sent: true });
    for (let i = 0; i < PENDING_CARDS_PER_GROUP; i++) {
      await createPendingApproval({
        approval_id: `gw-${i}`,
        session_id: 'sess-1',
        agent_group_id: 'ag-1',
        request_id: `gw-${i}`,
        action: GATEWAY_APPROVAL_ACTION,
        payload: '{}',
        created_at: now(),
        expires_at: new Date(Date.now() + 120_000).toISOString(),
        title: 'Gateway',
        options_json: '[]',
      });
    }
    deliver.mockClear();
    const warn = vi.spyOn(log, 'warn');

    for (let i = 0; i < PENDING_CARDS_PER_GROUP; i++) {
      expect(await request(i % 2 ? session2 : session)).toEqual({ sent: true });
    }
    // A card rejected and awaiting its reason still holds its slot.
    const [first] = (await getPendingApprovalsByAction('test_action')).filter((r) => r.session_id === 'sess-1');
    await markApprovalAwaitingReason(first.approval_id, new Date(Date.now() + 60_000).toISOString());

    const over = await request(session2);
    await request(session2);
    expect(over).toMatchObject({ sent: false, reason: expect.stringContaining(`${PENDING_CARDS_PER_GROUP} cards`) });
    // The reason goes back on every refusal; only the one note says it is not repeated.
    expect(over).not.toMatchObject({ reason: expect.stringContaining('not repeated') });
    expect(deliver).toHaveBeenCalledTimes(PENDING_CARDS_PER_GROUP);
    expect(await getPendingApprovalsByAction('test_action')).toHaveLength(PENDING_CARDS_PER_GROUP + 1);
    expect(notesTo('sess-2')).toEqual([
      expect.stringMatching(/^Not sent: test_action needs an approval card, .*this note is not repeated/),
    ]);
    // Every refusal reaches the host log.
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^Approval request refused/), expect.anything());

    // A rejected card leaves its row in an answered status; that frees the slot.
    await transitionPendingApprovalStatus(first.approval_id, 'awaiting_reason', 'rejected');
    expect(await request(session2)).toEqual({ sent: true });
    await request(session2);
    expect(notesTo('sess-2')).toHaveLength(2);
  });

  it('a refusal whose note fails to write tells the session on the retry', async () => {
    for (let i = 0; i < PENDING_CARDS_PER_GROUP; i++) await request();
    vi.mocked(writeSessionMessage).mockRejectedValueOnce(new Error('inbound locked'));

    await expect(request()).rejects.toThrow('inbound locked');
    await request();

    expect(vi.mocked(writeSessionMessage)).toHaveBeenCalledTimes(2);
  });

  it("counts an approver's delivered cards per local day, notes each session once, and opens at the next day", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-08T20:00:00.000Z'));
      // A card that never reached the approver does not count.
      deliver.mockRejectedValueOnce(new Error('platform down'));
      await request();
      for (let i = 0; i < CARDS_PER_DAY; i++) {
        expect(await request(i % 2 ? session2 : session)).toEqual({ sent: true });
        await answerAll();
      }

      const over = await request();
      await request();
      expect(over).toMatchObject({ sent: false, reason: expect.stringContaining(`${CARDS_PER_DAY} cards today`) });
      expect(deliver).toHaveBeenCalledTimes(CARDS_PER_DAY + 1);
      expect(await getPendingApprovalsByAction('test_action')).toHaveLength(0);
      expect(notesTo('sess-1').filter((t) => t.startsWith('Not sent:'))).toHaveLength(1);

      // The count is the chosen approver's: another approver still gets cards.
      await upsertUser({ id: 'slack:admin-2', kind: 'slack', display_name: 'Admin 2', created_at: now() });
      await createMessagingGroup({
        id: 'mg-dm-2',
        channel_type: DM_CHANNEL,
        platform_id: 'D-admin-2',
        name: 'Admin 2 DM',
        is_group: 0,
        unknown_sender_policy: 'strict',
        created_at: now(),
      });
      await upsertUserDm({
        user_id: 'slack:admin-2',
        channel_type: DM_CHANNEL,
        messaging_group_id: 'mg-dm-2',
        resolved_at: now(),
      });
      expect(
        await requestApproval({
          session,
          agentName: 'Agent',
          action: 'test_action',
          payload: {},
          title: 'Test Approval',
          question: 'Approve the thing?',
          approverUserId: 'slack:admin-2',
        }),
      ).toEqual({ sent: true });

      // 2026-12-09T02:00Z is a new UTC date but still 12-08 in the approver's zone.
      vi.setSystemTime(new Date('2026-12-09T02:00:00.000Z'));
      expect(await request()).toMatchObject({ sent: false });
      vi.setSystemTime(new Date('2026-12-09T08:30:00.000Z'));
      expect(await request()).toEqual({ sent: true });
    } finally {
      vi.useRealTimers();
    }
  });
});
