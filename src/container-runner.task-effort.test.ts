/**
 * A scheduled task's own effort reaches its container through the session's
 * context file, and the task's run log records it once the container has
 * started. The run log lives in the container-writable group folder, so a
 * write the host cannot make never stops the start.
 */
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SupervisedHandle } from './drivers/session-events.js';
import type { SessionSpec } from './drivers/types.js';

const ROOT = `${process.env.TEST_TMP}/nanoclaw-test-task-effort-spawn`;
const { prepare } = vi.hoisted(() => ({ prepare: vi.fn() }));
vi.mock('./config.js', async () => {
  const actual = await vi.importActual<typeof import('./config.js')>('./config.js');
  const root = `${process.env.TEST_TMP}/nanoclaw-test-task-effort-spawn`;
  return { ...actual, DATA_DIR: `${root}/data`, GROUPS_DIR: `${root}/groups`, TIMEZONE: 'UTC' };
});
vi.mock('./drivers/index.js', () => {
  const driver = { kind: 'fake', listSessions: async () => [], prepare, capabilities: () => ({}) };
  return { getSessionDriver: () => driver, isSessionEventsDriver: () => false };
});
vi.mock('./log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

import { isContainerRunning, killContainer, wakeContainer } from './container-runner.js';
import { ensureContainerConfig } from './db/container-configs.js';
import { closeDb, createAgentGroup, initTestDb, runMigrations } from './db/index.js';
import { getSession } from './db/sessions.js';
import { resetGatewayProvider } from './gateway-providers/index.js';
import { createScheduledTask, prepareScheduledTask } from './modules/scheduling/create.js';
import type { Session } from './types.js';

const STARTED = "Container started at effort high, the task's own.";
let session: Session;
let runLogPath: string;
const runLog = () => (fs.existsSync(runLogPath) ? fs.readFileSync(runLogPath, 'utf8') : '');

function startsWith(start: () => Promise<void>): void {
  prepare.mockImplementation(
    async (spec: SessionSpec) =>
      ({
        key: spec.key,
        name: 'nanoclaw-v2-task',
        start,
        async stop() {},
        async status() {
          return { phase: 'running' };
        },
        onTerminal() {},
      }) as unknown as SupervisedHandle,
  );
}

beforeEach(async () => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  prepare.mockReset();
  resetGatewayProvider({
    kind: 'fixture',
    agentSkills: [],
    sessions: {
      ensure: async () => ({
        contribution: { networkAccess: { endpoint: 'localhost', target: { kind: 'host' as const } } },
      }),
    },
    approvals: { subscribe: async () => {} },
  });
  await runMigrations(await initTestDb());
  await createAgentGroup({
    id: 'ag-1',
    name: 'Test Agent',
    folder: 'test-agent',
    agent_provider: null,
    created_at: '',
  });
  await ensureContainerConfig('ag-1');
  const task = await createScheduledTask(
    'ag-1',
    prepareScheduledTask({ name: 'nightly', prompt: 'x', recurrence: '0 1 * * *', timezone: 'UTC' }),
    { effort: 'high' },
  );
  session = (await getSession(task.session.id))!;
  runLogPath = `${ROOT}/groups/test-agent/tasks/${task.row.seriesId}.md`;
});

afterEach(async () => {
  if (isContainerRunning(session.id)) {
    killContainer(session.id, 'test-teardown');
    await vi.waitFor(() => expect(isContainerRunning(session.id)).toBe(false));
  }
  resetGatewayProvider();
  await closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe("a task's own effort at spawn", () => {
  it('reaches the container in its session context, and the run log says so once it has started', async () => {
    startsWith(async () => {});
    expect(await wakeContainer(session)).toBe(true);

    const context = JSON.parse(fs.readFileSync(`${ROOT}/data/v2-sessions/ag-1/.context/${session.id}.json`, 'utf8'));
    expect(context.effort).toBe('high');
    expect(runLog()).toContain(STARTED);
  });

  it('a start that fails writes no started line, however often it is retried', async () => {
    // The last step that can fail: everything before the container's own start has run.
    startsWith(async () => {
      throw new Error('fixture: the container did not start');
    });
    expect(await wakeContainer(session)).toBe(false);
    expect(await wakeContainer(session)).toBe(false);
    expect(runLog()).not.toContain('Container started');
  });

  it('a run log the host cannot write does not stop the start', async () => {
    startsWith(async () => {});
    fs.mkdirSync(runLogPath, { recursive: true }); // a directory where the log file goes
    expect(await wakeContainer(session)).toBe(true);
  });
});
