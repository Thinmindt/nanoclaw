/**
 * A tap on a question card nobody waits on any more, against real session
 * files: the card closes, and no stored answer ever wakes the session.
 */
import fs from 'fs';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_DIR = `${process.env.TEST_TMP}/nanoclaw-test-late-answers`;
vi.mock('../../config.js', async () => ({
  ...(await vi.importActual('../../config.js')),
  DATA_DIR: `${process.env.TEST_TMP}/nanoclaw-test-late-answers`,
}));
vi.mock('../../container-runner.js', () => ({
  getContainerStartedAtMs: vi.fn(() => Date.now()),
  isContainerRunning: vi.fn().mockReturnValue(false),
  wakeContainer: vi.fn().mockResolvedValue(true),
  killContainer: vi.fn(),
}));

import { wakeContainer } from '../../container-runner.js';
import { closeDb, createAgentGroup, initTestDb, runMigrations } from '../../db/index.js';
import { createPendingQuestion, createSession, getPendingQuestion } from '../../db/sessions.js';
import { inboundDbPath, outboundDbPath } from '../../mailbox/sqlite/paths.js';
import { reconcileSession } from '../../reconcile-session.js';
import { dispatchResponse } from '../../response-registry.js';
import { initSessionFolder, writeSessionMessage } from '../../session-manager.js';
import { grantRole } from '../permissions/db/user-roles.js';
import { createUser } from '../permissions/db/users.js';
import './index.js';

const now = () => new Date().toISOString();
const tap = () =>
  dispatchResponse({
    questionId: 'q-1',
    value: 'a',
    userId: 'owner',
    channelType: 'slack',
    platformId: 'C1',
    threadId: null,
  });

/** What the runner writes once nothing waits for the answer. */
function markDone(messageId: string): void {
  const db = new Database(outboundDbPath('ag-1', 'sess-1'));
  db.prepare("INSERT INTO processing_ack (message_id, status, status_changed) VALUES (?, 'completed', ?)").run(
    messageId,
    now(),
  );
  db.close();
}

function storedIds(): unknown[] {
  const db = new Database(inboundDbPath('ag-1', 'sess-1'), { readonly: true });
  const ids = db.prepare('SELECT id FROM messages_in ORDER BY seq').pluck().all();
  db.close();
  return ids;
}

beforeEach(async () => {
  vi.clearAllMocks();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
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
  initSessionFolder('ag-1', 'sess-1');
  await createUser({ id: 'slack:owner', kind: 'slack', display_name: null, created_at: now() });
  await grantRole({
    user_id: 'slack:owner',
    role: 'owner',
    agent_group_id: null,
    granted_by: null,
    granted_at: now(),
  });
  // Only the row, as a host that restarted after posting the card finds it.
  await createPendingQuestion({
    question_id: 'q-1',
    session_id: 'sess-1',
    message_out_id: 'q-1',
    platform_id: 'C1',
    channel_type: 'slack',
    thread_id: null,
    title: 'Pick one',
    options: [{ label: 'A', selectedLabel: 'A', value: 'a' }],
    created_at: now(),
  });
});

afterEach(async () => {
  await closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('late question answers', () => {
  it('closes the card and stores nothing once the question is marked done', async () => {
    markDone('qr-q-1');
    expect(await tap()).toBe('closed');
    expect(storedIds()).toEqual([]);
    expect(await getPendingQuestion('q-1')).toBeUndefined();
  });

  it('stores the answer to a question still waiting, after a host restart too, and wakes nothing', async () => {
    markDone('qr-another-question');
    expect(await tap()).toBe('accepted');
    expect(storedIds()).toEqual(['qr-q-1']);
    await reconcileSession('sess-1');
    expect(wakeContainer).not.toHaveBeenCalled();
  });

  it('wakes a session for a message, never for the answers stored beside it', async () => {
    const store = (id: string, kind: 'system' | 'chat') =>
      writeSessionMessage('ag-1', 'sess-1', { id, kind, timestamp: now(), content: '{}' });
    for (let i = 0; i < 10; i++) await store(`qr-old-${i}`, 'system');
    await reconcileSession('sess-1');
    expect(wakeContainer).not.toHaveBeenCalled();
    await store('chat-1', 'chat');
    await reconcileSession('sess-1');
    expect(wakeContainer).toHaveBeenCalledTimes(1);
  });
});
