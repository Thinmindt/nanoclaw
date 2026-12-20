import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual('../../config.js');
  return {
    ...actual,
    DATA_DIR: `${process.env.TEST_TMP}/nanoclaw-test-task-effort`,
    GROUPS_DIR: `${process.env.TEST_TMP}/nanoclaw-test-task-effort/groups`,
    TIMEZONE: 'UTC',
  };
});

vi.mock('../../container-runner.js', () => ({
  isContainerRunning: vi.fn().mockReturnValue(false),
  killContainer: vi.fn(),
}));

const TEST_DIR = `${process.env.TEST_TMP}/nanoclaw-test-task-effort`;

import { dispatch } from '../../cli/dispatch.js';
import type { CallerContext } from '../../cli/frame.js';
import '../../cli/resources/groups.js';
import '../../cli/resources/tasks.js';
import { createAgentGroup, closeDb, initTestDb, runMigrations } from '../../db/index.js';
import { ensureContainerConfig } from '../../db/container-configs.js';
import { createSession, getSession } from '../../db/sessions.js';
import { initSessionFolder, withExistingMailboxSession } from '../../session-manager.js';
import { createScheduledTask, prepareScheduledTask } from './create.js';
import { parseTaskEffort, taskRunEffort } from './task-effort.js';

const agent: CallerContext = { caller: 'agent', agentGroupId: 'ag-1', sessionId: 'chat-1', messagingGroupId: 'mg-1' };
const host: CallerContext = { caller: 'host' };

async function run(command: string, args: Record<string, unknown>, ctx = agent) {
  const resp = await dispatch({ id: command, command, args }, ctx);
  if (!resp.ok) throw new Error(resp.error.message);
  return resp.data as Record<string, unknown>;
}

async function createTask(effort: string) {
  return run('tasks-create', { name: 'nightly', prompt: 'x', recurrence: '0 1 * * *', effort });
}

async function startedEffort(sessionId: unknown) {
  return taskRunEffort((await getSession(String(sessionId)))!);
}

describe('task effort levels', () => {
  it('refuses max for a task', () => {
    expect(() => parseTaskEffort('max', 'xhigh')).toThrow('--effort must be one of low, medium, high, xhigh');
  });
});

describe('a task with its own effort', () => {
  beforeEach(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    await runMigrations(await initTestDb());
    await createAgentGroup({ id: 'ag-1', name: 'ag-1', folder: 'ag-1', agent_provider: null, created_at: '' });
    await ensureContainerConfig('ag-1');
    await createSession({
      id: 'chat-1',
      agent_group_id: 'ag-1',
      messaging_group_id: null,
      thread_id: null,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: '',
    });
    initSessionFolder('ag-1', 'chat-1');
  });

  afterEach(async () => {
    await closeDb();
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('shows in tasks get, and its session starts at that effort', async () => {
    const task = await createTask('high');

    expect((await run('tasks-get', { id: task.series_id })).effort).toBe('high');
    expect(await startedEffort(task.session_id)).toEqual({
      series: task.series_id,
      effort: 'high',
      line: "Container started at effort high, the task's own.",
    });
  });

  it('without one, or cleared, runs at the seat effort: no override reaches the container', async () => {
    // As a template stamps it, and as every task made before efforts existed: no effort key at all.
    const plain = await createScheduledTask(
      'ag-1',
      prepareScheduledTask({ name: 'stamped', prompt: 'x', recurrence: '0 1 * * *', timezone: 'UTC' }),
    );
    expect((await run('tasks-get', { id: plain.row.seriesId })).effort).toBeNull();
    expect(await startedEffort(plain.session.id)).toBeUndefined();

    const cleared = await createTask('high');
    await run('tasks-update', { id: cleared.series_id, effort: 'none' });
    expect((await run('tasks-get', { id: cleared.series_id })).effort).toBeNull();
    expect(await startedEffort(cleared.session_id)).toBeUndefined();
  });

  it('a chat session gets no override', async () => {
    expect(await startedEffort('chat-1')).toBeUndefined();
  });

  it('a task session whose series a restamp removed starts at the seat effort', async () => {
    const task = await createTask('high');
    // A restamp drops a template task this way, and the session stays.
    await withExistingMailboxSession('ag-1', String(task.session_id), (mailbox) =>
      mailbox.deleteTask(String(task.series_id)),
    );
    expect(await startedEffort(task.session_id)).toBeUndefined();
  });

  it('is refused above the ceiling the operator set, and a lowered ceiling holds an older task', async () => {
    const task = await createTask('xhigh');
    await run('groups-config-update', { id: 'ag-1', task_effort_ceiling: 'medium' }, host);

    await expect(run('tasks-update', { id: task.series_id, effort: 'high' })).rejects.toThrow(
      "above this seat's task effort ceiling, medium",
    );
    expect(await startedEffort(task.session_id)).toEqual({
      series: task.series_id,
      effort: 'medium',
      line: "Container started at effort medium: the task asks xhigh, above this seat's ceiling.",
    });
  });

  it('the ceiling takes a ladder level or "" for xhigh, never max', async () => {
    await expect(run('groups-config-update', { id: 'ag-1', task_effort_ceiling: 'max' }, host)).rejects.toThrow(
      '--task-effort-ceiling must be one of',
    );
    expect(
      (await run('groups-config-update', { id: 'ag-1', task_effort_ceiling: 'high' }, host)).task_effort_ceiling,
    ).toBe('high');
    expect(
      (await run('groups-config-update', { id: 'ag-1', task_effort_ceiling: '' }, host)).task_effort_ceiling,
    ).toBeNull();
  });

  it('update --effort on an unknown task is refused like any other update', async () => {
    await expect(run('tasks-update', { id: 'nope-1234', effort: 'low' })).rejects.toThrow(
      'no live task matched: nope-1234',
    );
  });
});
