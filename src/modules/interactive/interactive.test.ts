/**
 * Answers to an agent's question (ask_user_question): only one answer reaches
 * the agent, a failed write leaves the question open, and only people whose
 * typed message would get in may answer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Set by a test to hold one getSession, getPendingQuestion or canAccessAgentGroup call (a slow read). */
const slowRead = vi.hoisted(() => ({
  hold: undefined as Promise<void> | undefined,
  accessHold: undefined as Promise<void> | undefined,
  questionHold: undefined as Promise<void> | undefined,
}));
vi.mock('../../db/sessions.js', async () => {
  const actual = await vi.importActual<typeof import('../../db/sessions.js')>('../../db/sessions.js');
  return {
    ...actual,
    getSession: async (id: string) => {
      const hold = slowRead.hold;
      slowRead.hold = undefined;
      if (hold) await hold;
      return actual.getSession(id);
    },
    getPendingQuestion: async (id: string) => {
      const hold = slowRead.questionHold;
      slowRead.questionHold = undefined;
      if (hold) await hold;
      return actual.getPendingQuestion(id);
    },
  };
});
vi.mock('../permissions/access.js', async () => {
  const actual = await vi.importActual<typeof import('../permissions/access.js')>('../permissions/access.js');
  return {
    ...actual,
    canAccessAgentGroup: async (userId: string, agentGroupId: string) => {
      const hold = slowRead.accessHold;
      slowRead.accessHold = undefined;
      if (hold) await hold;
      return actual.canAccessAgentGroup(userId, agentGroupId);
    },
  };
});
vi.mock('../../session-manager.js', async () => ({
  ...(await vi.importActual('../../session-manager.js')),
  writeSessionMessage: vi.fn().mockResolvedValue(undefined),
}));

import {
  closeDb,
  createAgentGroup,
  createMessagingGroup,
  createMessagingGroupAgent,
  getDb,
  initTestDb,
  runMigrations,
} from '../../db/index.js';
import { createPendingQuestion, createSession, getPendingQuestion } from '../../db/sessions.js';
import { dispatchResponse, registerResponseHandler } from '../../response-registry.js';
import { writeSessionMessage } from '../../session-manager.js';
import type { SenderScope, UnknownSenderPolicy } from '../../types.js';
import { addMember } from '../permissions/db/agent-group-members.js';
import { grantRole } from '../permissions/db/user-roles.js';
import { createUser } from '../permissions/db/users.js';
import './index.js';

/** A later module's card (an approval), registered after this one as in the host. */
const approvalClicks = vi.fn(async (payload: { questionId: string }) =>
  payload.questionId === 'appr-1' ? ('accepted' as const) : false,
);
registerResponseHandler(approvalClicks);

const now = () => new Date().toISOString();
/**
 * A tap as the bridge reports it: the bare platform user id, the bot that was tapped, and an address that can differ
 * from the question's own (a Discord thread has two).
 */
const answer = (value: string, userId = 'owner', instance = 'slack') =>
  dispatchResponse({
    questionId: 'q-1',
    value,
    userId,
    instance,
    channelType: 'slack',
    platformId: 'C1-thread',
    threadId: null,
  });
/** The host knows a person by channel and id. */
const addUser = (id: string) => createUser({ id: `slack:${id}`, kind: 'slack', display_name: null, created_at: now() });
const makeAdmin = (id: string, role: 'owner' | 'admin', agentGroupId: string | null) =>
  grantRole({ user_id: `slack:${id}`, role, agent_group_id: agentGroupId, granted_by: null, granted_at: now() });

beforeEach(async () => {
  vi.clearAllMocks();
  await runMigrations(await initTestDb());
  await createAgentGroup({ id: 'ag-1', name: 'Agent', folder: 'agent', agent_provider: null, created_at: now() });
  await createSession({
    id: 'sess-1',
    agent_group_id: 'ag-1',
    messaging_group_id: null,
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'stopped',
    last_active: now(),
    created_at: now(),
  });
  await createPendingQuestion({
    question_id: 'q-1',
    session_id: 'sess-1',
    message_out_id: 'out-1',
    platform_id: 'C1',
    channel_type: 'slack',
    thread_id: null,
    title: 'Pick one',
    options: [
      { label: 'A', selectedLabel: 'A', value: 'a' },
      { label: 'B', selectedLabel: 'B', value: 'b' },
    ],
    created_at: now(),
  });
  await addUser('owner');
  await makeAdmin('owner', 'owner', null);
});

afterEach(async () => {
  await closeDb();
});

describe('question answers', () => {
  it('lets only one of two concurrent answers reach the agent', async () => {
    const outcomes = await Promise.all([answer('a'), answer('b')]);
    expect([...outcomes].sort()).toEqual(['accepted', 'ignored']);
    expect(writeSessionMessage).toHaveBeenCalledTimes(1);
    expect(await getPendingQuestion('q-1')).toBeUndefined();
  });

  it('keeps the question open when its answer could not be written, so a second click answers it', async () => {
    vi.mocked(writeSessionMessage).mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked'));
    expect(await answer('a')).toBe('ignored');
    expect(await getPendingQuestion('q-1')).toBeDefined();
    expect(await answer('b')).toBe('accepted');
    expect(writeSessionMessage).toHaveBeenCalledTimes(2);
    expect(await getPendingQuestion('q-1')).toBeUndefined();
  });

  it('a click that started before an earlier answer finished never answers again', async () => {
    let release!: () => void;
    // The first click's session read waits; a second click starts meanwhile.
    slowRead.hold = new Promise((resolve) => (release = resolve));
    const first = answer('a');
    // The second click is done before the first one's read returns.
    const second = await answer('b');
    release();
    expect([await first, second].sort()).toEqual(['accepted', 'ignored']);
    expect(writeSessionMessage).toHaveBeenCalledTimes(1);
  });

  it('writes one message id per question; a repeat answer the mailbox refuses closes the card', async () => {
    expect(await answer('a')).toBe('accepted');
    expect(vi.mocked(writeSessionMessage).mock.calls[0][2].id).toBe('qr-q-1');

    // The earlier answer was stored, but its question row is still there (its delete
    // failed, or the write failed after storing it).
    await createPendingQuestion({
      question_id: 'q-1',
      session_id: 'sess-1',
      message_out_id: 'out-1',
      platform_id: 'C1',
      channel_type: 'slack',
      thread_id: null,
      title: 'Pick one',
      options: [{ label: 'A', selectedLabel: 'A', value: 'a' }],
      created_at: now(),
    });
    const duplicate = Object.assign(new Error('UNIQUE constraint failed: messages_in.id'), {
      code: 'SQLITE_CONSTRAINT_PRIMARYKEY',
    });
    vi.mocked(writeSessionMessage).mockRejectedValueOnce(duplicate);
    expect(await answer('b')).toBe('closed');
    expect(await getPendingQuestion('q-1')).toBeUndefined();
  });

  it("leaves another module's card to its handler, even while a click on it is being read", async () => {
    let release!: () => void;
    slowRead.questionHold = new Promise((resolve) => (release = resolve));
    const click = () =>
      dispatchResponse({
        questionId: 'appr-1',
        value: 'approve',
        userId: 'u',
        channelType: 'slack',
        platformId: 'C1',
        threadId: null,
      });
    const first = click();
    // A second click on the same approval card arrives while the first is read.
    const second = await click();
    release();
    expect([await first, second]).toEqual(['accepted', 'accepted']);
    expect(approvalClicks).toHaveBeenCalledTimes(2);
  });
});

describe('who may answer a question', () => {
  /** The question's chat as one bot sees it. Without `scope`, it isn't wired to the agent that asked. */
  async function chat(policy: UnknownSenderPolicy, scope?: SenderScope, instance = 'slack'): Promise<void> {
    const id = `mg-${instance}`;
    await createMessagingGroup({
      id,
      channel_type: 'slack',
      platform_id: 'C1',
      instance,
      name: null,
      is_group: 1,
      unknown_sender_policy: policy,
      created_at: now(),
    });
    if (!scope) return;
    await createMessagingGroupAgent({
      id: `mga-${instance}`,
      messaging_group_id: id,
      agent_group_id: 'ag-1',
      engage_mode: 'pattern',
      engage_pattern: '.',
      sender_scope: scope,
      ignored_message_policy: 'drop',
      session_mode: 'shared',
      priority: 0,
      created_at: now(),
    });
  }

  it('takes the answer of the owner, a group admin and a member', async () => {
    await addUser('admin');
    await makeAdmin('admin', 'admin', 'ag-1');
    await addUser('member');
    await addMember({ user_id: 'slack:member', agent_group_id: 'ag-1', added_by: null, added_at: now() });
    await chat('strict', 'known');
    const question = (await getPendingQuestion('q-1'))!;
    for (const who of ['owner', 'admin', 'member']) {
      expect(await answer('a', who)).toBe('accepted');
      await createPendingQuestion(question);
    }
  });

  it("ignores a stranger's tap and leaves nothing behind", async () => {
    // A typed message here would record the sender, the drop and an approval request.
    await chat('request_approval', 'all');
    expect(await answer('a', 'stranger')).toBe('ignored');
    expect(writeSessionMessage).not.toHaveBeenCalled();
    expect(await getPendingQuestion('q-1')).toBeDefined();
    const left = await getDb().get(`SELECT (SELECT COUNT(*) FROM users) AS users,
      (SELECT COUNT(*) FROM unregistered_senders) AS dropped,
      (SELECT COUNT(*) FROM pending_sender_approvals) AS requests`);
    expect(left).toEqual({ users: 1, dropped: 0, requests: 0 });
  });

  it.each([
    ['public', 'all', 'accepted'],
    ['public', 'known', 'ignored'],
    ['public', undefined, 'ignored'],
  ] as const)('answers a stranger in a %s chat wired with scope %s: %s', async (policy, scope, outcome) => {
    await chat(policy, scope);
    expect(await answer('a', 'stranger')).toBe(outcome);
  });

  it('goes by the chat settings of the bot that was tapped', async () => {
    await chat('strict', 'known');
    await chat('public', 'all', 'slack-second');
    expect(await answer('a', 'stranger')).toBe('ignored');
    expect(await answer('a', 'stranger', 'slack-second')).toBe('accepted');
  });

  it("counts the owner's tap while a stranger's is still being checked", async () => {
    await chat('strict', 'known');
    let release!: () => void;
    slowRead.accessHold = new Promise((resolve) => (release = resolve));
    const strangers = answer('a', 'stranger');
    const owners = await answer('b');
    release();
    expect([await strangers, owners]).toEqual(['ignored', 'accepted']);
  });
});
