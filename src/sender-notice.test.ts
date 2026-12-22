/**
 * The sender of a message the sweep gives up on hears about it (src/sender-notice.ts), driven through the sweep's own
 * per-session pass (reconcileSession) over real session mailboxes: a person through the channel adapter, a peer seat
 * by one failure notice in its own session, or one line in its run log when that is a task session, after the dying
 * session's mailbox hold ends.
 */
import fs from 'fs';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./config.js', async () => ({
  ...(await vi.importActual<typeof import('./config.js')>('./config.js')),
  DATA_DIR: `${process.env.TEST_TMP}/nanoclaw-test-sender-notice`,
  GROUPS_DIR: `${process.env.TEST_TMP}/nanoclaw-test-sender-notice/groups`,
  TIMEZONE: 'America/New_York',
}));
vi.mock('./container-runner.js', () => ({
  getContainerStartedAtMs: vi.fn(),
  isContainerRunning: vi.fn(),
  wakeContainer: vi.fn().mockResolvedValue(true),
  killContainer: vi.fn(),
  stopOrphanedSessions: vi.fn(),
  retryPendingAdoptions: vi.fn(),
}));
/** Each pass's telling: the pass does not wait for it, so a test does. */
const tellings = vi.hoisted((): Promise<void>[] => []);
vi.mock('./sender-notice.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./sender-notice.js')>();
  return {
    ...actual,
    tellSenders: (...args: Parameters<typeof actual.tellSenders>) => {
      const telling = actual.tellSenders(...args);
      tellings.push(telling);
      return telling;
    },
  };
});
vi.mock('./modules/scheduling/recurrence.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./modules/scheduling/recurrence.js')>();
  return { ...actual, handleRecurrence: vi.fn(actual.handleRecurrence) };
});
vi.mock('./mailbox/sqlite/session-db.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./mailbox/sqlite/session-db.js')>();
  return { ...actual, retryWithBackoff: vi.fn(actual.retryWithBackoff) };
});

import { getContainerStartedAtMs, isContainerRunning, killContainer, wakeContainer } from './container-runner.js';
import { closeDb, createAgentGroup, initTestDb, runMigrations } from './db/index.js';
import { createMessagingGroup, setMessagingGroupDetachedAt } from './db/messaging-groups.js';
import { createSession, updateSession } from './db/sessions.js';
import { _resetDeliveryStateForTesting, setDeliveryAdapter } from './delivery.js';
import { startHostSweep, stopHostSweep } from './host-sweep.js';
import { log } from './log.js';
import { inboundDbPath, outboundDbPath } from './mailbox/sqlite/paths.js';
import { retryWithBackoff } from './mailbox/sqlite/session-db.js';
import { handleRecurrence } from './modules/scheduling/recurrence.js';
import { owedGiveUpLine, reconcileSession } from './reconcile-session.js';
import {
  destroySessionMailbox,
  initSessionFolder,
  resolveTaskSession,
  withExistingMailboxSession,
} from './session-manager.js';

const TEST_DIR = `${process.env.TEST_TMP}/nanoclaw-test-sender-notice`;
const AG = 'ag-dying';
const SESS = 'sess-dying';
const PEER_AG = 'ag-peer';
const PEER_SESS = 'sess-peer';
/** 04:05 in the host's zone (America/New_York in this file), so a line in UTC or the process's zone shows. */
const SENT_AT = '2026-12-20T09:05:00.000Z';
const NOT_SENT = 'Sender not told: no delivery adapter, or no attached chat';
const MINUTE_MS = 60_000; // DELIVERY_DEADLINE_MS in delivery.ts, SWEEP_INTERVAL_MS in host-sweep.ts

const deliver = vi.fn();

interface KilledRow {
  id?: string;
  seq?: number;
  kind?: string;
  tries?: number;
  trigger?: number;
  channelType?: string | null;
  platformId?: string | null;
  threadId?: string | null;
  content: Record<string, unknown>;
  sourceSessionId?: string | null;
}

/** A row in the dying session claimed two hours ago, by default a Discord message at its last try. */
function claimed(row: KilledRow): void {
  const claimedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const inbound = new Database(inboundDbPath(AG, SESS));
  inbound
    .prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, tries, trigger, channel_type, platform_id, thread_id,
                                content, source_session_id)
       VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id ?? 'm-1',
      row.seq ?? 101,
      row.kind ?? 'chat',
      SENT_AT,
      row.tries ?? 5,
      row.trigger ?? 1,
      row.channelType === undefined ? 'discord' : row.channelType,
      row.platformId === undefined ? 'discord:42' : row.platformId,
      row.threadId ?? null,
      JSON.stringify(row.content),
      row.sourceSessionId ?? null,
    );
  inbound.close();
  const outbound = new Database(outboundDbPath(AG, SESS));
  outbound.prepare("INSERT INTO processing_ack VALUES (?, 'processing', ?)").run(row.id ?? 'm-1', claimedAt);
  outbound.close();
}

type Row = { id: string; status: string; kind: string; trigger: number; content: string };

function rows(agentGroupId: string, sessionId: string): Row[] {
  const db = new Database(inboundDbPath(agentGroupId, sessionId), { readonly: true });
  try {
    return db.prepare('SELECT id, status, kind, trigger, content FROM messages_in ORDER BY seq').all() as Row[];
  } finally {
    db.close();
  }
}

function notices(agentGroupId: string, sessionId: string): Array<Record<string, unknown>> {
  return rows(agentGroupId, sessionId)
    .map(({ content }) => JSON.parse(content))
    .filter((content) => content.failureNotice === true);
}

function warnings(warn: { mock: { calls: unknown[][] } }, message: string): unknown[] {
  return warn.mock.calls.filter((call) => call[0] === message);
}

/** One reconcile pass over the dying session, and the lines it sends without waiting for them. */
async function reconcileAndTell(): Promise<void> {
  await reconcileSession(SESS);
  await Promise.all(tellings.splice(0));
}

beforeEach(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  const db = await initTestDb();
  await runMigrations(db);
  const created_at = new Date().toISOString();
  await createAgentGroup({ id: AG, name: 'Worker', folder: 'worker', agent_provider: null, created_at });
  await createAgentGroup({ id: PEER_AG, name: 'Planner', folder: 'planner', agent_provider: null, created_at });
  await createMessagingGroup({
    id: 'mg-discord',
    channel_type: 'discord',
    platform_id: 'discord:42',
    name: null,
    is_group: 1,
    unknown_sender_policy: 'strict',
    created_at,
  });
  const session = {
    agent_provider: null,
    thread_id: null,
    status: 'active' as const,
    container_status: 'stopped' as const,
    last_active: null,
    created_at,
  };
  await createSession({ ...session, id: SESS, agent_group_id: AG, messaging_group_id: 'mg-discord' });
  await createSession({ ...session, id: PEER_SESS, agent_group_id: PEER_AG, messaging_group_id: null });
  initSessionFolder(AG, SESS);
  initSessionFolder(PEER_AG, PEER_SESS);
  deliver.mockReset().mockResolvedValue('plat-1');
  setDeliveryAdapter({ deliver });
  vi.mocked(wakeContainer).mockClear();
  vi.mocked(killContainer).mockClear();
  vi.mocked(isContainerRunning).mockReturnValue(false);
  vi.mocked(getContainerStartedAtMs).mockImplementation(() => Date.now());
});

afterEach(async () => {
  stopHostSweep();
  vi.useRealTimers();
  tellings.length = 0;
  vi.restoreAllMocks();
  _resetDeliveryStateForTesting();
  await closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('a person whose message the sweep kills', () => {
  it('hears one line in the chat and thread they wrote in, naming its time and first words', async () => {
    claimed({
      threadId: 'thread-7',
      content: { sender: 'Pat', text: 'Could you look at the porch light schedule for tomorrow evening please' },
    });

    await reconcileAndTell();

    expect(deliver.mock.calls).toEqual([
      [
        'discord',
        'discord:42',
        'thread-7',
        'chat',
        JSON.stringify({
          text: "Your message at 04:05 ('Could you look at the porch light schedu…') was not processed. Please send it again.",
        }),
        undefined,
        'discord',
      ],
    ]);
    expect(rows(AG, SESS)[0].status).toBe('failed');
  });

  it('hears nothing while the message still has tries left', async () => {
    claimed({ tries: 0, content: { sender: 'Pat', text: 'hello' } });

    await reconcileAndTell();

    expect(deliver).not.toHaveBeenCalled();
    expect(rows(AG, SESS)[0].status).toBe('pending');
  });

  it('hears the first words of a Chat SDK message', async () => {
    claimed({ kind: 'chat-sdk', content: { text: 'lights?', author: { userName: 'pat' }, attachments: [] } });

    await reconcileAndTell();

    expect(JSON.parse(deliver.mock.calls[0][4]).text).toBe(
      "Your message at 04:05 ('lights?') was not processed. Please send it again.",
    );
  });

  it('hears only the time of a message with no text', async () => {
    claimed({ kind: 'chat-sdk', content: { attachments: [{ type: 'image' }] } });

    await reconcileAndTell();

    expect(JSON.parse(deliver.mock.calls[0][4]).text).toBe(
      'Your message at 04:05 was not processed. Please send it again.',
    );
  });

  it('is told after the row is failed and the session has its own line, outside the mailbox hold', async () => {
    claimed({ content: { sender: 'Pat', text: 'hello' } });
    let seen: { status: string; notices: number } | undefined;
    deliver.mockImplementation(async () => {
      // Throws "Nested mailbox session" if the send ran inside the sweep's hold on this mailbox.
      await withExistingMailboxSession(AG, SESS, () => undefined);
      seen = { status: rows(AG, SESS)[0].status, notices: notices(AG, SESS).length };
      return 'plat-1';
    });

    await reconcileAndTell();

    expect(seen).toEqual({ status: 'failed', notices: 1 });
  });

  it('is told when a running container went silent on it and was killed', async () => {
    claimed({ content: { sender: 'Pat', text: 'hello' } });
    vi.mocked(isContainerRunning).mockReturnValue(true);

    await reconcileAndTell();

    expect(killContainer).toHaveBeenCalledWith(SESS, 'claim-stuck');
    expect(rows(AG, SESS)[0].status).toBe('failed');
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('is told when a later step of the same pass throws', async () => {
    claimed({ content: { sender: 'Pat', text: 'hello' } });
    vi.mocked(handleRecurrence).mockRejectedValueOnce(new Error('database is locked'));
    vi.spyOn(log, 'error').mockImplementation(() => {});

    await reconcileAndTell();

    expect(rows(AG, SESS)[0].status).toBe('failed');
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('is told when a later row of the same reset throws', async () => {
    claimed({ content: { sender: 'Pat', text: 'hello' } });
    claimed({ id: 'm-2', seq: 102, tries: 0, content: { sender: 'Pat', text: 'later' } });
    vi.mocked(retryWithBackoff).mockImplementationOnce(() => {
      throw new Error('database is locked');
    });
    vi.spyOn(log, 'error').mockImplementation(() => {});

    await reconcileAndTell();

    expect(rows(AG, SESS)[0]).toMatchObject({ id: 'm-1', status: 'failed' });
    expect(deliver.mock.calls.map((call) => JSON.parse(call[4]).text)).toEqual([
      "Your message at 04:05 ('hello') was not processed. Please send it again.",
    ]);
  });

  it('a send that throws is logged once; the row stays failed, the session line stands, and nothing is resent', async () => {
    claimed({ content: { sender: 'Pat', text: 'hello' } });
    deliver.mockRejectedValue(new Error('Discord 503'));
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});

    await reconcileAndTell();
    await reconcileAndTell();

    expect(deliver).toHaveBeenCalledTimes(1);
    expect(warnings(warn, 'Failed to tell the sender a message was given up')).toHaveLength(1);
    expect(rows(AG, SESS)[0].status).toBe('failed');
    expect(notices(AG, SESS)).toHaveLength(1);
  });

  it('a send that never settles holds up neither the sweep nor the next sender', async () => {
    claimed({ content: { sender: 'Pat', text: 'first' } });
    claimed({ id: 'm-2', seq: 102, content: { sender: 'Sam', text: 'second' } });
    deliver.mockReturnValueOnce(new Promise(() => {}));
    vi.spyOn(log, 'warn').mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    startHostSweep();
    // The hung send's deadline and the next tick: the first tick ended while the send was still out.
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(2), { timeout: 10_000 });
    expect(deliver).toHaveBeenCalledTimes(1);
    // Claimed after the first pass, so only the next tick's pass can fail it.
    claimed({ id: 'm-3', seq: 103, trigger: 0, content: { sender: 'Pat', text: 'third' } });
    await vi.advanceTimersByTimeAsync(MINUTE_MS);

    await vi.waitFor(() => expect(rows(AG, SESS).find((row) => row.id === 'm-3')?.status).toBe('failed'));
    expect(deliver.mock.calls.map((call) => JSON.parse(call[4]).text)).toEqual([
      expect.stringContaining('first'),
      expect.stringContaining('second'),
    ]);
  }, 20_000);

  it.each([
    {
      late: 'lands',
      err: null,
      logged: ['info', 'Line to the sender landed after its deadline'] as const,
    },
    {
      late: 'fails',
      err: new Error('socket hang up'),
      logged: ['warn', 'Line to the sender failed after its deadline'] as const,
    },
  ])('a send that $late late is logged and not repeated', async ({ err, logged: [level, message] }) => {
    claimed({ content: { sender: 'Pat', text: 'hello' } });
    let settle!: () => void;
    deliver.mockReturnValueOnce(
      new Promise((resolve, reject) => {
        settle = () => (err ? reject(err) : resolve('plat-late'));
      }),
    );
    const logs = { info: vi.spyOn(log, 'info'), warn: vi.spyOn(log, 'warn').mockImplementation(() => {}) };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const pass = reconcileAndTell();
    await vi.waitFor(() => expect(deliver).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(MINUTE_MS);
    await pass;
    expect(warnings(logs.warn, 'Line to the sender passed its deadline')).toHaveLength(1);
    settle();
    await vi.advanceTimersByTimeAsync(0);
    await reconcileAndTell();

    expect(warnings(logs[level], message)).toEqual([[message, expect.objectContaining({ messageId: 'm-1' })]]);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('is skipped with a log line when there is no delivery adapter', async () => {
    claimed({ content: { sender: 'Pat', text: 'hello' } });
    _resetDeliveryStateForTesting();
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});

    await reconcileAndTell();

    expect(warnings(warn, NOT_SENT)).toEqual([[NOT_SENT, expect.objectContaining({ adapter: false })]]);
  });

  it('is skipped with a log line when no messaging group holds the chat', async () => {
    claimed({ platformId: 'discord:99', content: { sender: 'Pat', text: 'hello' } });
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});

    await reconcileAndTell();

    expect(deliver).not.toHaveBeenCalled();
    expect(warnings(warn, NOT_SENT)).toEqual([
      [NOT_SENT, expect.objectContaining({ adapter: true, messagingGroupId: undefined })],
    ]);
  });

  it('is skipped with a log line when the bot was removed from the chat', async () => {
    claimed({ content: { sender: 'Pat', text: 'hello' } });
    await setMessagingGroupDetachedAt('mg-discord', new Date().toISOString());
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});

    await reconcileAndTell();

    expect(deliver).not.toHaveBeenCalled();
    expect(warnings(warn, NOT_SENT)).toEqual([
      [NOT_SENT, expect.objectContaining({ messagingGroupId: 'mg-discord', detachedAt: expect.any(String) })],
    ]);
  });

  it('a task run with a chat route tells nobody', async () => {
    claimed({ kind: 'task', content: { prompt: 'digest' } });

    await reconcileAndTell();

    expect(deliver).not.toHaveBeenCalled();
  });

  it('a host system line on the agent channel, with no source session, tells nobody', async () => {
    claimed({ channelType: 'agent', platformId: AG, content: { sender: 'system', text: 'create_agent failed' } });
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});

    await reconcileAndTell();

    expect(deliver).not.toHaveBeenCalled();
    expect(warnings(warn, NOT_SENT)).toEqual([]);
    expect(notices(AG, SESS)).toHaveLength(1);
  });

  it('a row whose content is not JSON is owed no line, and deciding that does not throw', () => {
    expect(owedGiveUpLine({ trigger: 1, content: 'not json' })).toBe(false);
  });

  it('guard (a): a row that asked for no turn tells nobody', async () => {
    claimed({ trigger: 0, content: { sender: 'Pat', text: 'earlier line' } });

    await reconcileAndTell();

    expect(rows(AG, SESS)[0].status).toBe('failed');
    expect(deliver).not.toHaveBeenCalled();
  });
});

describe('a peer seat whose message the sweep kills', () => {
  const fromPeer = { channelType: 'agent', platformId: PEER_AG, sourceSessionId: PEER_SESS };

  it('gets one failure notice in the session that sent it, waking nothing', async () => {
    claimed({ ...fromPeer, content: { sender: 'Planner', text: 'Please review PR 12' } });

    await reconcileAndTell();

    const [notice, ...rest] = rows(PEER_AG, PEER_SESS);
    expect(rest).toEqual([]);
    expect(notice).toMatchObject({ kind: 'chat', trigger: 0, status: 'pending' });
    expect(JSON.parse(notice.content)).toMatchObject({
      sender: 'system',
      failureNotice: true,
      text: "Your message to Worker at 04:05 ('Please review PR 12') was not processed.",
    });
    expect(vi.mocked(wakeContainer).mock.calls.map(([session]) => session.id)).not.toContain(PEER_SESS);
    expect(deliver).not.toHaveBeenCalled();
  });

  it.each([
    { run: 'a scheduled run', status: 'active' as const },
    { run: 'a one-off task that has finished', status: 'closed' as const },
  ])('that is $run gets the line in its run log and no row', async ({ status }) => {
    const { session: task } = await resolveTaskSession(PEER_AG, 'digest-a1b2');
    await updateSession(task.id, { status });
    claimed({ ...fromPeer, sourceSessionId: task.id, content: { sender: 'Planner', text: 'Please review PR 12' } });

    await reconcileAndTell();

    expect(rows(PEER_AG, task.id)).toEqual([]);
    expect(fs.readFileSync(`${TEST_DIR}/groups/planner/tasks/digest-a1b2.md`, 'utf8')).toMatch(
      /^[^\n]* — Your message to Worker at 04:05 \('Please review PR 12'\) was not processed\.\n$/,
    );
  });

  it('gets nothing when its session is closed', async () => {
    claimed({ ...fromPeer, content: { text: 'hi' } });
    await updateSession(PEER_SESS, { status: 'closed' });

    await reconcileAndTell();

    expect(rows(PEER_AG, PEER_SESS)).toEqual([]);
  });

  it('gets nothing when the source session is not of the agent the row names', async () => {
    claimed({ ...fromPeer, platformId: 'ag-someone-else', content: { text: 'hi' } });

    await reconcileAndTell();

    expect(rows(PEER_AG, PEER_SESS)).toEqual([]);
  });

  it('gets nothing, and nothing throws, when its mailbox is gone', async () => {
    claimed({ ...fromPeer, content: { text: 'hi' } });
    await destroySessionMailbox(PEER_AG, PEER_SESS);
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});

    await reconcileAndTell();

    expect(fs.existsSync(inboundDbPath(PEER_AG, PEER_SESS))).toBe(false);
    expect(warnings(warn, 'Failed to tell the sender a message was given up')).toHaveLength(0);
  });

  it('a self-send gets only the session line it already has', async () => {
    claimed({ channelType: 'agent', platformId: AG, sourceSessionId: SESS, content: { text: 'note to self' } });

    await reconcileAndTell();

    expect(notices(AG, SESS)).toHaveLength(1);
  });

  it("guard (b): a peer's failure notice that is killed tells nobody", async () => {
    claimed({ ...fromPeer, content: { sender: 'system', text: 'peer failed', failureNotice: true } });

    await reconcileAndTell();

    expect(rows(AG, SESS)[0].status).toBe('failed');
    expect(rows(PEER_AG, PEER_SESS)).toEqual([]);
  });
});
