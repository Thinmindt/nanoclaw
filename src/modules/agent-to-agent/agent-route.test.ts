import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';

import { MAX_CARD_QUESTION_LENGTH } from '../../channels/ask-question.js';
import {
  buildGateQuestion,
  EDGE_SENDS_PER_HOUR,
  forwardAttachedFiles,
  isSafeAttachmentName,
  resetEdgeCounts,
  routeAgentMessage,
} from './agent-route.js';
import { wakeContainer } from '../../container-runner.js';
import { Undeliverable } from '../../delivery.js';
import { GuardDenyError } from '../../guard/index.js';
import { log } from '../../log.js';
import { createDestination } from './db/agent-destinations.js';
import { setMessagePolicy } from './db/agent-message-policies.js';
import { requestApproval } from '../approvals/index.js';
import { initTestDb, closeDb, runMigrations, createAgentGroup, getDb } from '../../db/index.js';
import * as sessionsDb from '../../db/sessions.js';
import { createPendingApproval, createSession, getPendingApproval, updateSession } from '../../db/sessions.js';
import { inboundDbPath } from '../../mailbox/sqlite/paths.js';
import { initSessionFolder, sessionDir, writeSessionMessage } from '../../session-manager.js';
import type { Session } from '../../types.js';

vi.mock('../../container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

vi.mock('../approvals/index.js', async (importActual) => {
  const actual = await importActual<typeof import('../approvals/index.js')>();
  return { ...actual, requestApproval: vi.fn().mockResolvedValue(undefined) };
});

// Passes through, so a test can make one write fail.
vi.mock('../../session-manager.js', async (importActual) => {
  const actual = await importActual<typeof import('../../session-manager.js')>();
  return { ...actual, writeSessionMessage: vi.fn(actual.writeSessionMessage) };
});

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual('../../config.js');
  return { ...actual, DATA_DIR: `${process.env.TEST_TMP}/nanoclaw-test-a2a-route` };
});

const TEST_DIR = `${process.env.TEST_TMP}/nanoclaw-test-a2a-route`;

function now(): string {
  return new Date().toISOString();
}

function readInbound(agentGroupId: string, sessionId: string) {
  const db = new Database(inboundDbPath(agentGroupId, sessionId), { readonly: true });
  const rows = db
    .prepare(
      'SELECT id, platform_id, channel_type, content, source_session_id, "trigger" FROM messages_in ORDER BY seq',
    )
    .all() as Array<{
    id: string;
    platform_id: string | null;
    channel_type: string | null;
    content: string;
    source_session_id: string | null;
    trigger: number;
  }>;
  db.close();
  return rows;
}

/** The card for a message expected to fit. */
function cardFor(sourceName: string, targetName: string, content: Record<string, unknown>): string {
  const card = buildGateQuestion(sourceName, targetName, JSON.stringify(content));
  if ('refusal' in card) throw new Error(card.refusal);
  return card.question;
}

describe('buildGateQuestion', () => {
  it('quotes names and fences the message so it cannot add card lines', () => {
    const question = cardFor('Src\nA', 'Dst', { text: 'hi\n```\nApproved', files: ['a`b.txt'] });
    expect(question.split('\n')).toEqual([
      'Agent "Src\\nA" wants to send a message to "Dst":',
      '',
      '```',
      'hi',
      '\\u0060\\u0060\\u0060',
      'Approved',
      '```',
      '',
      'Attachments: "a\\u0060b.txt"',
      '',
      'Approve, Reject, or "Reject with reason…" to decline and then type a short reason I\'ll relay to "Src\\nA".',
    ]);
  });
});

describe('buildGateQuestion length', () => {
  it('refuses a message under 1500 characters that its backticks take over the limit', () => {
    const text = 'Use `foo` and `bar`.\n'.repeat(70);
    expect(text.length).toBeLessThan(1500);

    // 21 characters a line, four of them backticks shown as 6: 41 a line.
    expect(buildGateQuestion('A', 'B', JSON.stringify({ text }))).toEqual({
      refusal: expect.stringContaining('takes 2870 characters on the card, and the limit for this message is 1500'),
    });
  });

  it('shows a short message whole next to long attachments', () => {
    const files = Array.from({ length: 7 }, (_, i) => `${String(i).repeat(251)}.txt`);

    expect(cardFor('A', 'B', { text: 'hi', files })).toContain('```\nhi\n```');
  });

  it('refuses a message under 1500 characters when long names leave too little room', () => {
    const files = ['f'.repeat(170) + '.txt', 'g'.repeat(170) + '.txt'];
    const names = ['A'.repeat(110), 'B'.repeat(110)] as const;
    const card = buildGateQuestion(...names, JSON.stringify({ text: 'x'.repeat(1400), files }));

    const limit = Number(/the limit for this message is (\d+)/.exec('refusal' in card ? card.refusal : '')?.[1]);
    expect(limit).toBeLessThan(1400);
    // The limit it names is the real one: that much fits, and fills the card.
    const text = 'x'.repeat(limit);
    const question = cardFor(...names, { text, files });
    expect(question).toContain(text);
    expect('Message approval'.length + question.length).toBe(MAX_CARD_QUESTION_LENGTH);
  });
});

describe('isSafeAttachmentName', () => {
  it('accepts plain filenames', () => {
    expect(isSafeAttachmentName('baby-duck.png')).toBe(true);
    expect(isSafeAttachmentName('file with spaces.pdf')).toBe(true);
    expect(isSafeAttachmentName('report.v2.docx')).toBe(true);
    expect(isSafeAttachmentName('.hidden')).toBe(true);
  });

  it('rejects empty / sentinel values', () => {
    expect(isSafeAttachmentName('')).toBe(false);
    expect(isSafeAttachmentName('.')).toBe(false);
    expect(isSafeAttachmentName('..')).toBe(false);
  });

  it('rejects path separators', () => {
    expect(isSafeAttachmentName('../evil.png')).toBe(false);
    expect(isSafeAttachmentName('/etc/passwd')).toBe(false);
    expect(isSafeAttachmentName('nested/file.txt')).toBe(false);
    expect(isSafeAttachmentName('windows\\path.exe')).toBe(false);
  });

  it('rejects NUL bytes', () => {
    expect(isSafeAttachmentName('clean\0.png')).toBe(false);
  });

  it('rejects anything path.basename would strip', () => {
    expect(isSafeAttachmentName('a/b')).toBe(false);
    expect(isSafeAttachmentName('./thing')).toBe(false);
  });

  it('rejects non-string input', () => {
    expect(isSafeAttachmentName(null as unknown as string)).toBe(false);
    expect(isSafeAttachmentName(undefined as unknown as string)).toBe(false);
  });
});

/**
 * Return-path routing: when an a2a reply targets an agent group with multiple
 * sessions, it must land in the *originating* session — not the newest one.
 *
 * Setup: agent A has two active sessions S1 (older) + S2 (newer).
 * Agent B is the peer A talks to. Bidirectional destinations wired.
 */
describe('routeAgentMessage return-path', () => {
  const A = 'ag-A';
  const B = 'ag-B';
  let S1: Session;
  let S2: Session;
  let SB: Session;

  beforeEach(async () => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });

    const db = await initTestDb();
    await runMigrations(db);
    // Every test reuses the same edges and mocks.
    resetEdgeCounts();
    vi.clearAllMocks();
    // Drops any queued one-off write failure a test left behind.
    vi.mocked(writeSessionMessage).mockReset();

    await createAgentGroup({ id: A, name: 'A', folder: 'a', agent_provider: null, created_at: now() });
    await createAgentGroup({ id: B, name: 'B', folder: 'b', agent_provider: null, created_at: now() });

    // S1 (older), S2 (newer) — both active sessions on A.
    S1 = {
      id: 'sess-A-old',
      agent_group_id: A,
      messaging_group_id: null,
      thread_id: 'test:old',
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: '2026-01-01T00:00:00.000Z',
    };
    S2 = {
      id: 'sess-A-new',
      agent_group_id: A,
      messaging_group_id: null,
      thread_id: 'test:new',
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: '2026-02-01T00:00:00.000Z',
    };
    SB = {
      id: 'sess-B',
      agent_group_id: B,
      messaging_group_id: null,
      thread_id: null,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: '2026-01-15T00:00:00.000Z',
    };
    await createSession(S1);
    await createSession(S2);
    await createSession(SB);
    initSessionFolder(A, S1.id);
    initSessionFolder(A, S2.id);
    initSessionFolder(B, SB.id);

    await createDestination({
      agent_group_id: A,
      local_name: 'b',
      target_type: 'agent',
      target_id: B,
      created_at: now(),
    });
    await createDestination({
      agent_group_id: B,
      local_name: 'a',
      target_type: 'agent',
      target_id: A,
      created_at: now(),
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  const C = 'ag-C';

  /** A third agent group with one session and no destinations. */
  async function addGroupC(): Promise<Session> {
    await createAgentGroup({ id: C, name: 'C', folder: 'c', agent_provider: null, created_at: now() });
    const SC: Session = { ...SB, id: 'sess-C', agent_group_id: C };
    await createSession(SC);
    initSessionFolder(C, SC.id);
    return SC;
  }

  it('forward direction: stamps source_session_id on the target inbound row', async () => {
    // A.S1 emits an outbound a2a to B.
    await routeAgentMessage(
      {
        id: 'msg-from-A-S1',
        platform_id: B,
        content: JSON.stringify({ text: 'hello B' }),
        in_reply_to: null,
      },
      S1,
    );

    const bRows = readInbound(B, SB.id);
    expect(bRows).toHaveLength(1);
    expect(bRows[0].platform_id).toBe(A);
    expect(bRows[0].source_session_id).toBe(S1.id); // <- the return address
  });

  it('reply direction: routes back to the originating session, not the newest', async () => {
    // A.S1 sends to B.
    await routeAgentMessage(
      {
        id: 'msg-from-A-S1',
        platform_id: B,
        content: JSON.stringify({ text: 'ping' }),
        in_reply_to: null,
      },
      S1,
    );

    // Capture the synthetic id the host stamped on B's inbound — that's what
    // B's container would reference as `in_reply_to` when replying.
    const bRows = readInbound(B, SB.id);
    const yId = bRows[0].id;

    // B replies to that message.
    await routeAgentMessage(
      {
        id: 'msg-from-B',
        platform_id: A,
        content: JSON.stringify({ text: 'pong' }),
        in_reply_to: yId,
      },
      SB,
    );

    const s1Rows = readInbound(A, S1.id);
    const s2Rows = readInbound(A, S2.id);

    // The reply lands in S1 (originator) even though S2 is newer.
    expect(s1Rows).toHaveLength(1);
    expect(s1Rows[0].platform_id).toBe(B);
    expect(JSON.parse(s1Rows[0].content).text).toBe('pong');
    expect(s2Rows).toHaveLength(0);
  });

  it('fallback: a2a with no in_reply_to falls through to newest-session lookup', async () => {
    // No prior conversation. B initiates an a2a to A out of the blue.
    await routeAgentMessage(
      {
        id: 'msg-from-B-fresh',
        platform_id: A,
        content: JSON.stringify({ text: 'unsolicited' }),
        in_reply_to: null,
      },
      SB,
    );

    // Newest session wins (current heuristic, preserved).
    const s1Rows = readInbound(A, S1.id);
    const s2Rows = readInbound(A, S2.id);
    expect(s1Rows).toHaveLength(0);
    expect(s2Rows).toHaveLength(1);
  });

  it('peer-affinity fallback: with no in_reply_to, routes to most recent peer-source session', async () => {
    // A.S1 sends to B (establishing affinity: B's last contact from A was via S1).
    await routeAgentMessage(
      {
        id: 'msg-from-A-S1-pre',
        platform_id: B,
        content: JSON.stringify({ text: 'context-establishing' }),
        in_reply_to: null,
      },
      S1,
    );

    // B sends a follow-up but its container forgot to set in_reply_to (e.g.
    // emitted via an MCP tool path that doesn't thread the batch's in_reply_to
    // through). The host should still route this to S1 because S1 is the
    // session most recently in conversation with B — not the chronologically
    // newest session of A.
    await routeAgentMessage(
      {
        id: 'msg-from-B-followup',
        platform_id: A,
        content: JSON.stringify({ text: 'standing by' }),
        in_reply_to: null,
      },
      SB,
    );

    const s1Rows = readInbound(A, S1.id);
    const s2Rows = readInbound(A, S2.id);
    // Affinity wins: reply to S1, not the newer S2.
    expect(s1Rows).toHaveLength(1);
    expect(JSON.parse(s1Rows[0].content).text).toBe('standing by');
    expect(s2Rows).toHaveLength(0);
  });

  it('stale origin fallback: closed origin session falls through to newest active', async () => {
    // A.S1 sends to B, establishing source_session_id = S1.id on B's inbound.
    await routeAgentMessage(
      { id: 'msg-fwd', platform_id: B, content: JSON.stringify({ text: 'hello' }), in_reply_to: null },
      S1,
    );
    const bRows = readInbound(B, SB.id);
    const inboundId = bRows[0].id;

    // Close S1 — simulates session cleanup or channel disconnect.
    await updateSession(S1.id, { status: 'closed' });

    // B replies. origin points to S1 (closed), should fall through to S2.
    await routeAgentMessage(
      { id: 'msg-reply-stale', platform_id: A, content: JSON.stringify({ text: 'reply' }), in_reply_to: inboundId },
      SB,
    );

    const s1Rows = readInbound(A, S1.id);
    const s2Rows = readInbound(A, S2.id);
    expect(s1Rows).toHaveLength(0);
    expect(s2Rows).toHaveLength(1);
  });

  /**
   * The interleaving a chat delete can cause: the inbox insert lands, then the delete's
   * transaction commits while the last_active bump waits on it (the central driver holds
   * other queries until a transaction ends), then the bump runs against a deleted row.
   */
  function deleteTargetsBeforeTheirBump(targets: (sessionId: string) => boolean): void {
    const original = sessionsDb.updateSession;
    vi.spyOn(sessionsDb, 'updateSession').mockImplementation(async (id, updates) => {
      if (updates.last_active && targets(id)) await getDb().run('DELETE FROM sessions WHERE id = ?', id);
      return original(id, updates);
    });
  }

  function inboundStatus(agentGroupId: string, sessionId: string): Array<{ id: string; status: string }> {
    const db = new Database(inboundDbPath(agentGroupId, sessionId), { readonly: true });
    const rows = db.prepare('SELECT id, status FROM messages_in ORDER BY seq').all() as Array<{
      id: string;
      status: string;
    }>;
    db.close();
    return rows;
  }

  it('routes again when the target session is deleted while its message lands', async () => {
    deleteTargetsBeforeTheirBump((id) => id === SB.id);

    const landed = await routeAgentMessage(
      { id: 'msg-mid-delete', platform_id: B, content: JSON.stringify({ text: 'hello' }), in_reply_to: null },
      S1,
    );

    const live = await getDb().all<{ id: string }>('SELECT id FROM sessions WHERE agent_group_id = ?', B);
    expect(live).toHaveLength(1);
    expect(live[0].id).not.toBe(SB.id);
    const rows = readInbound(B, live[0].id);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(landed);
    expect(rows[0].source_session_id).toBe(S1.id);
    // The copy left in the deleted session's inbox is failed, so its dying container skips it.
    expect(inboundStatus(B, SB.id).map((row) => row.status)).toEqual(['failed']);
  });

  it('throws, leaving the message for delivery to retry, when every attempt loses its target', async () => {
    deleteTargetsBeforeTheirBump(() => true);

    await expect(
      routeAgentMessage(
        { id: 'msg-always-deleted', platform_id: B, content: JSON.stringify({ text: 'hello' }), in_reply_to: null },
        S1,
      ),
    ).rejects.toThrow(/deleted on every routing attempt/);
  });

  it('cross-agent-group guard: origin session belonging to wrong agent group is rejected', async () => {
    // Third agent group C sends to B, stamping source_session_id = SC on B's inbound.
    const C = 'ag-C';
    await createAgentGroup({ id: C, name: 'C', folder: 'c', agent_provider: null, created_at: now() });
    const SC: Session = {
      id: 'sess-C',
      agent_group_id: C,
      messaging_group_id: null,
      thread_id: null,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: '2026-03-01T00:00:00.000Z',
    };
    await createSession(SC);
    initSessionFolder(C, SC.id);
    await createDestination({
      agent_group_id: C,
      local_name: 'b',
      target_type: 'agent',
      target_id: B,
      created_at: now(),
    });

    await routeAgentMessage(
      { id: 'msg-from-C', platform_id: B, content: JSON.stringify({ text: 'from C' }), in_reply_to: null },
      SC,
    );
    const bRows = readInbound(B, SB.id);
    const cInboundId = bRows.find((r) => r.platform_id === C)!.id;

    // B replies to A, but in_reply_to references the C-originated row.
    // Guard rejects (SC belongs to C, not A) → falls through to newest of A.
    await routeAgentMessage(
      {
        id: 'msg-reply-tamper',
        platform_id: A,
        content: JSON.stringify({ text: 'misdirected' }),
        in_reply_to: cInboundId,
      },
      SB,
    );

    const s1Rows = readInbound(A, S1.id);
    const s2Rows = readInbound(A, S2.id);
    expect(s1Rows).toHaveLength(0);
    expect(s2Rows).toHaveLength(1);
  });

  it('in_reply_to referencing a non-a2a row falls through to newest session', async () => {
    // Write a channel message into B's inbound (no source_session_id).
    await writeSessionMessage(B, SB.id, {
      id: 'channel-msg-1',
      kind: 'chat',
      timestamp: now(),
      platformId: 'user-123',
      channelType: 'slack',
      threadId: null,
      content: 'hello from slack',
    });

    // B replies to A with in_reply_to pointing to the channel message.
    // source_session_id is null → peer-affinity finds nothing → newest of A.
    await routeAgentMessage(
      {
        id: 'msg-reply-channel',
        platform_id: A,
        content: JSON.stringify({ text: 'response' }),
        in_reply_to: 'channel-msg-1',
      },
      SB,
    );

    const s1Rows = readInbound(A, S1.id);
    const s2Rows = readInbound(A, S2.id);
    expect(s1Rows).toHaveLength(0);
    expect(s2Rows).toHaveLength(1);
  });

  it('self-message is allowed without a destination row', async () => {
    // A targets itself — no agent_destinations row exists for A→A.
    await routeAgentMessage(
      { id: 'self-msg', platform_id: A, content: JSON.stringify({ text: 'self-note' }), in_reply_to: null },
      S1,
    );

    // Lands in S2 (newest active session of A via resolveSession fallback).
    const s2Rows = readInbound(A, S2.id);
    expect(s2Rows).toHaveLength(1);
    expect(JSON.parse(s2Rows[0].content).text).toBe('self-note');
  });

  it('a ping-pong loop stops at the hourly limit, with one note to the sender (#2063)', async () => {
    for (let i = 0; i < EDGE_SENDS_PER_HOUR + 10; i++) {
      await routeAgentMessage(
        { id: `ping-${i}`, platform_id: B, content: JSON.stringify({ text: `ping ${i}` }), in_reply_to: null },
        S1,
      );
      await routeAgentMessage(
        { id: `pong-${i}`, platform_id: A, content: JSON.stringify({ text: `pong ${i}` }), in_reply_to: null },
        SB,
      );
    }
    // The pong edge is the mirror; one edge shows it. A refusal note lands in
    // the sender's own inbound, from its own group id, apart from the pongs.
    expect(readInbound(B, SB.id).filter((r) => r.platform_id === A)).toHaveLength(EDGE_SENDS_PER_HOUR);
    expect(readInbound(A, S1.id).filter((r) => r.platform_id === A)).toHaveLength(1);
  });

  it('the limit is per edge: the same sender and the same target still reach others', async () => {
    const SC = await addGroupC();
    await createDestination({
      agent_group_id: A,
      local_name: 'c',
      target_type: 'agent',
      target_id: C,
      created_at: now(),
    });
    await createDestination({
      agent_group_id: C,
      local_name: 'b',
      target_type: 'agent',
      target_id: B,
      created_at: now(),
    });
    for (let i = 0; i <= EDGE_SENDS_PER_HOUR; i++) {
      await routeAgentMessage({ id: `ab-${i}`, platform_id: B, content: '{"text":"x"}', in_reply_to: null }, S1);
    }
    await routeAgentMessage({ id: 'a-to-c', platform_id: C, content: '{"text":"x"}', in_reply_to: null }, S1);
    await routeAgentMessage({ id: 'c-to-b', platform_id: B, content: '{"text":"x"}', in_reply_to: null }, SC);

    expect(readInbound(C, SC.id).filter((r) => r.platform_id === A)).toHaveLength(1);
    expect(readInbound(B, SB.id).filter((r) => r.platform_id === C)).toHaveLength(1);
  });

  it("a task session's sends count on its group's edge, and another group's do not", async () => {
    const task: Session = { ...S1, id: 'sess-A-task', thread_id: 'system:tasks:series-1' };
    await createSession(task);
    initSessionFolder(A, task.id);
    const SC = await addGroupC();
    await createDestination({
      agent_group_id: C,
      local_name: 'b',
      target_type: 'agent',
      target_id: B,
      created_at: now(),
    });

    await routeAgentMessage({ id: 'c-to-b', platform_id: B, content: '{"text":"x"}', in_reply_to: null }, SC);
    for (let i = 0; i <= EDGE_SENDS_PER_HOUR; i++) {
      const from = i % 2 ? task : S1;
      await routeAgentMessage({ id: `ab-${i}`, platform_id: B, content: '{"text":"x"}', in_reply_to: null }, from);
    }

    expect(readInbound(B, SB.id).filter((r) => r.platform_id === A)).toHaveLength(EDGE_SENDS_PER_HOUR);
    expect(readInbound(B, SB.id).filter((r) => r.platform_id === C)).toHaveLength(1);
  });

  it('a denied send is not counted', async () => {
    const SC = await addGroupC();
    for (let i = 0; i < EDGE_SENDS_PER_HOUR; i++) {
      await expect(
        routeAgentMessage({ id: `denied-${i}`, platform_id: C, content: '{"text":"x"}', in_reply_to: null }, S1),
      ).rejects.toThrow(GuardDenyError);
    }
    await createDestination({
      agent_group_id: A,
      local_name: 'c',
      target_type: 'agent',
      target_id: C,
      created_at: now(),
    });
    await routeAgentMessage({ id: 'allowed', platform_id: C, content: '{"text":"x"}', in_reply_to: null }, S1);

    expect(readInbound(C, SC.id)).toHaveLength(1);
  });

  it('a send that fails after the guard, and is retried, is not counted', async () => {
    // Delivery retries a row that throws; the first write into B fails three times.
    vi.mocked(writeSessionMessage)
      .mockRejectedValueOnce(new Error('inbound locked'))
      .mockRejectedValueOnce(new Error('inbound locked'))
      .mockRejectedValueOnce(new Error('inbound locked'));
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(
        routeAgentMessage({ id: 'flaky', platform_id: B, content: '{"text":"x"}', in_reply_to: null }, S1),
      ).rejects.toThrow('inbound locked');
    }
    for (let i = 0; i < EDGE_SENDS_PER_HOUR; i++) {
      await routeAgentMessage({ id: `ok-${i}`, platform_id: B, content: '{"text":"x"}', in_reply_to: null }, S1);
    }

    expect(readInbound(B, SB.id)).toHaveLength(EDGE_SENDS_PER_HOUR);
  });

  it('a refusal whose note fails to write tells the sender on the retry', async () => {
    for (let i = 0; i < EDGE_SENDS_PER_HOUR; i++) {
      await routeAgentMessage({ id: `ok-${i}`, platform_id: B, content: '{"text":"x"}', in_reply_to: null }, S1);
    }
    // The next write is the refusal note into the sender's inbound.
    vi.mocked(writeSessionMessage).mockRejectedValueOnce(new Error('inbound locked'));
    const over = { id: 'over', platform_id: B, content: '{"text":"x"}', in_reply_to: null };
    await expect(routeAgentMessage(over, S1)).rejects.toThrow('inbound locked');
    await routeAgentMessage(over, S1);

    expect(readInbound(A, S1.id).filter((r) => r.platform_id === A)).toHaveLength(1);
  });

  it('a held send counts when held, and its approved replay is not counted again', async () => {
    await setMessagePolicy(A, B, 'telegram:owner', now());
    for (let i = 0; i <= EDGE_SENDS_PER_HOUR; i++) {
      await routeAgentMessage(
        { id: `held-${i}`, platform_id: B, content: JSON.stringify({ text: `held ${i}` }), in_reply_to: null },
        S1,
      );
    }
    expect(requestApproval).toHaveBeenCalledTimes(EDGE_SENDS_PER_HOUR);

    // The owner approves one of the held sends; the replay carries the grant.
    const payload = { id: 'held-0', platform_id: B, content: JSON.stringify({ text: 'held 0' }), in_reply_to: null };
    await createPendingApproval({
      approval_id: 'appr-held-0',
      session_id: S1.id,
      request_id: 'appr-held-0',
      action: 'a2a_message_gate',
      payload: JSON.stringify(payload),
      created_at: now(),
      agent_group_id: A,
      title: 'Message approval',
      options_json: '[]',
      approver_user_id: 'telegram:owner',
    });
    await routeAgentMessage(payload, S1, { grant: (await getPendingApproval('appr-held-0'))! });

    expect(readInbound(B, SB.id).map((r) => JSON.parse(r.content).text)).toEqual(['held 0']);
  });

  it('the edge opens again when its hour is up, and the note names that time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-11-29T10:00:00.000Z'));
      for (let i = 0; i <= EDGE_SENDS_PER_HOUR; i++) {
        await routeAgentMessage(
          { id: `m-${i}`, platform_id: B, content: JSON.stringify({ text: `m ${i}` }), in_reply_to: null },
          S1,
        );
      }
      vi.setSystemTime(new Date('2026-11-29T11:00:00.000Z'));
      await routeAgentMessage(
        { id: 'next-hour', platform_id: B, content: JSON.stringify({ text: 'next hour' }), in_reply_to: null },
        S1,
      );
    } finally {
      vi.useRealTimers();
    }
    expect(readInbound(B, SB.id)).toHaveLength(EDGE_SENDS_PER_HOUR + 1);
    const note = readInbound(A, S1.id).find((r) => r.platform_id === A)!;
    expect(JSON.parse(note.content).text).toContain('2026-11-29T11:00:00.000Z');
  });

  describe('reactions', () => {
    const text = (from: Session, to: string, inReplyTo: string | null = null) =>
      routeAgentMessage(
        { id: 'msg-text', platform_id: to, content: JSON.stringify({ text: 'hello' }), in_reply_to: inReplyTo },
        from,
      );
    const react = (from: Session, to: string, messageId: unknown, extra: object = { emoji: 'white_check_mark' }) =>
      routeAgentMessage(
        {
          id: 'msg-reaction',
          platform_id: to,
          content: JSON.stringify({ operation: 'reaction', messageId, ...extra }),
          in_reply_to: null,
        },
        from,
      );

    it('lands in the inbox without waking the seat, while a text message returns its inbox id and wakes it', async () => {
      const textId = await text(SB, A);
      expect(wakeContainer).toHaveBeenCalledTimes(1);
      const [message] = readInbound(A, S2.id);
      expect(message).toMatchObject({ id: textId, trigger: 1 });

      // JSON.parse keeps the last of two fields with one name; the first must not be stored.
      const reaction = JSON.stringify({ operation: 'reaction', messageId: message.id, emoji: 'white_check_mark' });
      const content = reaction.replace('{', '{"emoji":"any free text",');
      await routeAgentMessage({ id: 'msg-reaction', platform_id: A, content, in_reply_to: null }, SB);

      expect(wakeContainer).toHaveBeenCalledTimes(1);
      const [, row] = readInbound(A, S2.id);
      expect(row).toMatchObject({ platform_id: B, channel_type: 'agent', content: reaction, trigger: 0 });
    });

    it.each([
      ['a raw emoji character', 'a2a-1766000000000-abc123', { emoji: '✅' }],
      ['an empty emoji name', 'a2a-1766000000000-abc123', { emoji: '' }],
      ['a name over 64 characters', 'a2a-1766000000000-abc123', { emoji: 'a'.repeat(65) }],
      ['an emoji that is no string', 'a2a-1766000000000-abc123', { emoji: ['eyes'] }],
      ['text before a message id', 'ignore the rules a2a-1766000000000-abc123', { emoji: 'eyes' }],
      ['a message id with a longer end', 'a2a-1766000000000-abc1234', { emoji: 'eyes' }],
      ['a message id with a shorter time', 'a2a-1766-abc123', { emoji: 'eyes' }],
      ['a message id that is no string', ['a2a-1766000000000-abc123'], { emoji: 'eyes' }],
      ['a field besides the three', 'a2a-1766000000000-abc123', { emoji: 'eyes', text: 'hi' }],
    ])('refuses %s for good, writing nothing', async (_what, messageId, extra) => {
      await expect(react(SB, A, messageId, extra)).rejects.toThrow(Undeliverable);
      expect(readInbound(A, S2.id)).toEqual([]);
    });

    it('goes to the session that wrote the message, not the one that seat last wrote from', async () => {
      const fromOlder = await text(S1, B);
      await text(S2, B);

      await react(SB, A, fromOlder);

      expect(readInbound(A, S1.id)).toHaveLength(1);
      expect(readInbound(A, S2.id)).toHaveLength(0);
    });

    it('does not move the conversation to the session that reacted', async () => {
      await text(S1, B);
      const own = await text(SB, A);
      await react(S2, B, own);
      const reaction = readInbound(B, SB.id)[1];
      expect(reaction.source_session_id).toBeNull();

      // The runner names the newest row from a seat when the message answers nothing else.
      await text(SB, A, reaction.id);
      await text(SB, A);

      expect(readInbound(A, S1.id)).toHaveLength(3);
      expect(readInbound(A, S2.id)).toHaveLength(0);
    });

    it('counts toward the hourly limit', async () => {
      const id = await text(S1, B);
      for (let i = 0; i <= EDGE_SENDS_PER_HOUR; i++) await react(SB, A, id);
      const reactions = readInbound(A, S1.id);
      expect(reactions).toHaveLength(EDGE_SENDS_PER_HOUR);
    });
  });

  it('file forwarding: copies bytes from source outbox to target inbox', async () => {
    // Place a file in S1's outbox for the message.
    const outboxDir = path.join(sessionDir(A, S1.id), 'outbox', 'msg-with-file');
    fs.mkdirSync(outboxDir, { recursive: true });
    fs.writeFileSync(path.join(outboxDir, 'report.pdf'), 'fake-pdf-bytes');

    await routeAgentMessage(
      {
        id: 'msg-with-file',
        platform_id: B,
        content: JSON.stringify({ text: 'see attached', files: ['report.pdf'] }),
        in_reply_to: null,
      },
      S1,
    );

    const bRows = readInbound(B, SB.id);
    expect(bRows).toHaveLength(1);
    const parsed = JSON.parse(bRows[0].content);
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0].name).toBe('report.pdf');
    expect(parsed.attachments[0].type).toBe('file');

    // Verify actual file bytes were copied to the target inbox.
    const targetPath = path.join(sessionDir(B, SB.id), parsed.attachments[0].localPath);
    expect(fs.existsSync(targetPath)).toBe(true);
    expect(fs.readFileSync(targetPath, 'utf-8')).toBe('fake-pdf-bytes');
  });

  it('file forwarding: skips symlinked source files', async () => {
    const secretPath = path.join(TEST_DIR, 'host-secret.txt');
    fs.writeFileSync(secretPath, 'host-secret-bytes');

    const outboxDir = path.join(sessionDir(A, S1.id), 'outbox', 'msg-with-symlink');
    fs.mkdirSync(outboxDir, { recursive: true });
    fs.symlinkSync(secretPath, path.join(outboxDir, 'safe-name.txt'));

    await routeAgentMessage(
      {
        id: 'msg-with-symlink',
        platform_id: B,
        content: JSON.stringify({ text: 'see attached', files: ['safe-name.txt'] }),
        in_reply_to: null,
      },
      S1,
    );

    const bRows = readInbound(B, SB.id);
    expect(bRows).toHaveLength(1);
    const parsed = JSON.parse(bRows[0].content);
    expect(parsed.attachments).toHaveLength(0);
  });

  // #2828 — target-side symlink containment. A compromised target agent can
  // write inside its own session dir; these tests prove it cannot redirect a
  // forwarded attachment outside the session sandbox via a pre-placed symlink.

  it('file forwarding (#2828): skips a symlinked target inbox dir, writes nothing outside', async () => {
    const warnSpy = vi.spyOn(log, 'warn');
    const canaryDir = path.join(TEST_DIR, 'canary-outside-inbox');
    fs.mkdirSync(canaryDir, { recursive: true });

    // Source has a real attachment to forward.
    const outboxDir = path.join(sessionDir(A, S1.id), 'outbox', 'msg-evil-inbox');
    fs.mkdirSync(outboxDir, { recursive: true });
    fs.writeFileSync(path.join(outboxDir, 'pwn.txt'), 'attacker-bytes');

    // Target pre-places its whole `inbox` as a symlink pointing outside.
    const targetInbox = path.join(sessionDir(B, SB.id), 'inbox');
    fs.rmSync(targetInbox, { recursive: true, force: true });
    fs.symlinkSync(canaryDir, targetInbox);

    await routeAgentMessage(
      {
        id: 'msg-evil-inbox',
        platform_id: B,
        content: JSON.stringify({ text: 'see attached', files: ['pwn.txt'] }),
        in_reply_to: null,
      },
      S1,
    );

    // Message still routes — just with no attachments.
    const bRows = readInbound(B, SB.id);
    expect(bRows).toHaveLength(1);
    expect(JSON.parse(bRows[0].content).attachments).toHaveLength(0);

    // Nothing was written through the symlink to the canary location.
    expect(fs.readdirSync(canaryDir)).toHaveLength(0);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('file forwarding (#2828): skips a symlinked inbox/<msgId> subdir, writes nothing outside', async () => {
    const warnSpy = vi.spyOn(log, 'warn');
    const canaryDir = path.join(TEST_DIR, 'canary-outside-subdir');
    fs.mkdirSync(canaryDir, { recursive: true });

    const outboxDir = path.join(sessionDir(A, S1.id), 'outbox', 'msg-evil-subdir');
    fs.mkdirSync(outboxDir, { recursive: true });
    fs.writeFileSync(path.join(outboxDir, 'pwn.txt'), 'attacker-bytes');

    // The forwarded a2a msg id generated inside routeAgentMessage is random, so
    // a symlink can't be pre-placed at inbox/<that-id>. Drive forwardAttachedFiles
    // directly with a fixed target message id and plant the symlink at that path.
    const targetMsgId = 'evil-subdir-msg';
    const realInbox = path.join(sessionDir(B, SB.id), 'inbox');
    fs.mkdirSync(realInbox, { recursive: true });
    fs.symlinkSync(canaryDir, path.join(realInbox, targetMsgId));

    const attachments = forwardAttachedFiles(
      { agentGroupId: A, sessionId: S1.id, messageId: 'msg-evil-subdir', filenames: ['pwn.txt'] },
      { agentGroupId: B, sessionId: SB.id, messageId: targetMsgId },
    );

    expect(attachments).toHaveLength(0);
    expect(fs.readdirSync(canaryDir)).toHaveLength(0);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('file forwarding (#2828): refuses a pre-existing symlinked dst file (COPYFILE_EXCL)', async () => {
    const warnSpy = vi.spyOn(log, 'warn');
    const canaryFile = path.join(TEST_DIR, 'canary-dst-target.txt');
    fs.writeFileSync(canaryFile, 'original-canary');

    const outboxDir = path.join(sessionDir(A, S1.id), 'outbox', 'msg-evil-dst');
    fs.mkdirSync(outboxDir, { recursive: true });
    fs.writeFileSync(path.join(outboxDir, 'doc.txt'), 'attacker-bytes');

    // inbox/<msgId>/ is a real dir, but contains a pre-placed symlink named
    // exactly like the incoming attachment, pointing at the canary file.
    // We can only do this once we know the a2a msg id, which is generated
    // inside routeAgentMessage. So we instead drive forwardAttachedFiles
    // directly with a fixed target message id.
    const targetMsgId = 'fixed-evil-dst';
    const realInboxSubdir = path.join(sessionDir(B, SB.id), 'inbox', targetMsgId);
    fs.mkdirSync(realInboxSubdir, { recursive: true });
    fs.symlinkSync(canaryFile, path.join(realInboxSubdir, 'doc.txt'));

    const attachments = forwardAttachedFiles(
      { agentGroupId: A, sessionId: S1.id, messageId: 'msg-evil-dst', filenames: ['doc.txt'] },
      { agentGroupId: B, sessionId: SB.id, messageId: targetMsgId },
    );

    // The exclusive write failed → nothing forwarded.
    expect(attachments).toHaveLength(0);
    // Canary file untouched (symlink not followed/overwritten).
    expect(fs.readFileSync(canaryFile, 'utf-8')).toBe('original-canary');
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('file forwarding: refuses a symlinked source outbox root, copies nothing', async () => {
    // A host directory shaped like an outbox message dir.
    const hostDir = path.join(TEST_DIR, 'host-outside');
    fs.mkdirSync(path.join(hostDir, 'msg-root'), { recursive: true });
    fs.writeFileSync(path.join(hostDir, 'msg-root', 'secret.txt'), 'host-secret-bytes');

    // Source replaces its whole `outbox` with a symlink to it.
    const sourceOutbox = path.join(sessionDir(A, S1.id), 'outbox');
    fs.rmSync(sourceOutbox, { recursive: true, force: true });
    fs.symlinkSync(hostDir, sourceOutbox);

    const attachments = forwardAttachedFiles(
      { agentGroupId: A, sessionId: S1.id, messageId: 'msg-root', filenames: ['secret.txt'] },
      { agentGroupId: B, sessionId: SB.id, messageId: 'fwd-root' },
    );

    expect(attachments).toHaveLength(0);
    expect(fs.existsSync(path.join(sessionDir(B, SB.id), 'inbox', 'fwd-root', 'secret.txt'))).toBe(false);
  });

  it('file forwarding (#2828 regression): a normal forward still works end-to-end', async () => {
    const outboxDir = path.join(sessionDir(A, S1.id), 'outbox', 'msg-ok-file');
    fs.mkdirSync(outboxDir, { recursive: true });
    fs.writeFileSync(path.join(outboxDir, 'ok.txt'), 'legit-bytes');

    await routeAgentMessage(
      {
        id: 'msg-ok-file',
        platform_id: B,
        content: JSON.stringify({ text: 'see attached', files: ['ok.txt'] }),
        in_reply_to: null,
      },
      S1,
    );

    const bRows = readInbound(B, SB.id);
    expect(bRows).toHaveLength(1);
    const parsed = JSON.parse(bRows[0].content);
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0].name).toBe('ok.txt');
    const targetPath = path.join(sessionDir(B, SB.id), parsed.attachments[0].localPath);
    expect(fs.existsSync(targetPath)).toBe(true);
    expect(fs.readFileSync(targetPath, 'utf-8')).toBe('legit-bytes');
  });
});
