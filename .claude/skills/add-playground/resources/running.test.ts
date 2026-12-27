/**
 * `ncl running show` and `stop` through the real command barrel and dispatch, against real session mailboxes and
 * the real restart of a conversation. The fakes are the clock and the containers: which run, and a kill that ends
 * one. What a playground run does with its stop time is in `playground-tool.test.ts`, and what a fresh container
 * reads first in `container/agent-runner/src/poll-loop.restart-note.test.ts`. The board's requests are read from a
 * real file.
 */
import { randomUUID } from 'crypto';
import fs from 'fs';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';

const TEST_DIR = `${process.env.TEST_TMP}/running-command`;
vi.mock('../../config.js', async () => ({
  ...(await vi.importActual('../../config.js')),
  DATA_DIR: `${process.env.TEST_TMP}/running-command`,
  GROUPS_DIR: `${process.env.TEST_TMP}/running-command/groups`,
}));
/** The setting that names the request file, as `.env` would hold it. */
const settings = vi.hoisted((): { RUNNING_STOP_REQUESTS?: string } => ({}));
vi.mock('../../env.js', async (importOriginal) => {
  const env = await importOriginal<typeof import('../../env.js')>();
  return {
    ...env,
    envValue: (key: string) => (key === 'RUNNING_STOP_REQUESTS' ? settings[key] : env.envValue(key)),
  };
});
/** Start times of the containers that are up, by session. */
const up = vi.hoisted(() => new Map<string, number>());
const wake = vi.hoisted(() => vi.fn(async ({ id }: { id: string }) => void (up.has(id) || up.set(id, Date.now()))));
vi.mock('../../container-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../container-runner.js')>()),
  isContainerRunning: (id: string) => up.has(id),
  getContainerStartedAtMs: (id: string) => up.get(id),
  killContainer: (id: string, _reason: string, onExit?: () => void) =>
    void setTimeout(() => {
      up.delete(id);
      onExit?.();
    }, 1000),
  wakeContainer: wake,
}));

import { closeDb, createAgentGroup, initTestDb, runMigrations } from '../../db/index.js';
import { createMessagingGroup } from '../../db/messaging-groups.js';
import { createSession } from '../../db/sessions.js';
import { startHostModules } from '../../host-lifecycle.js';
import { log } from '../../log.js';
import { inboundDbPath, outboundDbPath } from '../../mailbox/sqlite/paths.js';
import { type PlaygroundRun, playgroundRuns } from '../../restart-warning.js';
import { initSessionFolder, writeSessionMessage } from '../../session-manager.js';
import '../commands/index.js';
import { dispatch } from '../dispatch.js';
import type { CallerContext } from '../frame.js';

const HOST: CallerContext = { caller: 'host' };
const ncl = (command: string, args: Record<string, unknown> = {}, ctx: CallerContext = HOST) =>
  dispatch({ id: 'x', command, args }, ctx);
const stop = (id: string) => ncl(`running-stop-${id}`, { by: 'the owner' });

/** A conversation of the one seat, with its container up. */
async function conversation(id: string, room: string | null = null): Promise<void> {
  await createSession({
    id,
    agent_group_id: 'seat',
    messaging_group_id: room,
    thread_id: `thread-${id}`,
    agent_provider: null,
    status: 'active',
    container_status: 'running',
    last_active: null,
    created_at: new Date().toISOString(),
  });
  initSessionFolder('seat', id);
  up.set(id, 1);
}

/** Give a conversation a message its container has picked up. */
async function work(id: string): Promise<void> {
  await writeSessionMessage('seat', id, {
    id: `job-${id}`,
    kind: 'chat',
    timestamp: new Date().toISOString(),
    content: JSON.stringify({ text: 'the job' }),
  });
  outbound(id, `INSERT INTO processing_ack VALUES ('job-${id}', 'processing', datetime('now'))`);
}

function outbound(id: string, sql: string): void {
  const db = new Database(outboundDbPath('seat', id));
  db.exec(sql);
  db.close();
}

function inbox(id: string): { text: string; on_wake: number; status: string }[] {
  const db = new Database(inboundDbPath('seat', id), { readonly: true });
  const rows = db.prepare('SELECT content, on_wake, status FROM messages_in ORDER BY seq').all() as {
    content: string;
    on_wake: number;
    status: string;
  }[];
  db.close();
  return rows.map(({ content, ...row }) => ({ ...row, text: (JSON.parse(content) as { text: string }).text }));
}

const records = () =>
  fs
    .readFileSync(`${TEST_DIR}/running-stops.jsonl`, 'utf-8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, string>);

const pass = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000);

beforeEach(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  up.clear();
  wake.mockClear();
  await runMigrations(await initTestDb());
  await createAgentGroup({
    id: 'seat',
    name: 'Seat',
    folder: 'seat',
    agent_provider: null,
    created_at: new Date().toISOString(),
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});
afterEach(async () => {
  playgroundRuns.clear();
  vi.useRealTimers();
  await closeDb();
});

function addRun(id: string, result: PlaygroundRun['result']): PlaygroundRun {
  const run = {
    seat: 'Seat',
    sessionId: 'asker',
    startedAt: Date.now(),
    timeoutS: 600,
    gpu: true,
    warned: false,
    result,
  };
  playgroundRuns.set(id, run);
  return run;
}

describe('the list', () => {
  it('is written to a file, with the time: runs, and conversations with a container up, working or idle', async () => {
    await createMessagingGroup({
      id: 'room',
      channel_type: 'discord',
      platform_id: 'discord:1',
      name: '#workshop',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: new Date().toISOString(),
    });
    await conversation('busy', 'room');
    await work('busy');
    await conversation('quiet');
    await conversation('down');
    up.delete('down');
    const run = addRun('run-1', new Promise(() => {}));
    const warned = vi.spyOn(log, 'warn');
    const asked = new Date().toISOString();
    await startHostModules({} as Parameters<typeof startHostModules>[0]);
    const list = await vi.waitFor(() => JSON.parse(fs.readFileSync(`${TEST_DIR}/running.json`, 'utf-8')));
    expect(list).toEqual({
      written_at: expect.any(String),
      note: expect.stringMatching(/Codex seat leaves running .* looks idle/),
      running: [
        {
          id: 'run-1',
          kind: 'playground run',
          seat: 'Seat',
          state: 'working',
          started_at: new Date(run.startedAt).toISOString(),
          time_limit_s: 600,
          device: 'GPU',
        },
        { id: 'busy', kind: 'conversation', seat: 'Seat', state: 'working', conversation: '#workshop thread-busy' },
        { id: 'quiet', kind: 'conversation', seat: 'Seat', state: 'idle', conversation: 'thread-quiet' },
      ],
    });
    expect(list.written_at >= asked).toBe(true);
    playgroundRuns.clear();
    // One write that fails does not end the writing.
    fs.mkdirSync(`${TEST_DIR}/running.json.tmp`);
    await pass(5);
    await vi.waitFor(() => expect(warned).toHaveBeenCalled());
    fs.rmdirSync(`${TEST_DIR}/running.json.tmp`);
    await pass(5);
    await vi.waitFor(() => {
      const next = JSON.parse(fs.readFileSync(`${TEST_DIR}/running.json`, 'utf-8'));
      expect(next.written_at > list.written_at).toBe(true);
      expect(next.running).toHaveLength(2);
    });
  });
});

describe('stopping a conversation', () => {
  it('warns it, stops only it after 300 seconds, and starts it once with the note and its old message', async () => {
    await conversation('busy');
    await work('busy');
    await conversation('other');
    await work('other');
    const asked = Date.now();
    expect(await stop('busy')).toMatchObject({ ok: true, data: { stop_at: new Date(asked + 300_000).toISOString() } });
    expect(inbox('busy')).toMatchObject([
      { text: 'the job' },
      { text: expect.stringMatching(/stopping the job in this conversation \(busy\): at .*, in 300 seconds/) },
    ]);
    const shown = await ncl('running-show');
    expect(shown).toMatchObject({
      human: expect.stringMatching(/^working {2}Seat {2}conversation busy .*, stops at /),
    });
    expect((shown as { data: { running: object[] } }).data.running[0]).toMatchObject({
      stop_at: new Date(asked + 300_000).toISOString(),
    });
    await pass(100);
    expect(await stop('busy')).toMatchObject({ error: { message: expect.stringContaining('Nothing has changed') } });
    expect(inbox('busy')).toHaveLength(2);
    await pass(199);
    expect(up.get('busy')).toBe(1);

    await pass(4);
    await vi.waitFor(() => expect(records()).toHaveLength(2));
    // Once with the warning, which finds it up, and once for the fresh container.
    expect(wake.mock.calls.map(([session]) => session.id)).toEqual(['busy', 'busy']);
    expect(up.get('busy')).toBeGreaterThanOrEqual(asked + 301_000);
    expect(inbox('busy')).toMatchObject([
      { text: 'the job', status: 'pending' },
      { on_wake: 0 },
      { text: expect.stringMatching(/^The operator stopped this job\. Don't start it again until/), on_wake: 1 },
    ]);
    expect([up.get('other'), inbox('other').length]).toEqual([1, 1]);

    const request = {
      by: 'the owner',
      id: 'busy',
      kind: 'conversation',
      seat: 'Seat',
      conversation: 'thread-busy',
      asked_at: new Date(asked).toISOString(),
      stop_at: new Date(asked + 300_000).toISOString(),
    };
    expect(records()).toEqual([
      { event: 'asked', ...request },
      { event: 'stopped', ...request, ended_at: expect.any(String) },
    ]);
    expect(Date.parse(records()[1].ended_at)).toBeGreaterThanOrEqual(asked + 301_000);
  });

  it('leaves it alone when it is no longer working at the stop time', async () => {
    await conversation('done');
    outbound('done', "INSERT INTO session_state VALUES ('running_work', '1', '')");
    await stop('done');
    outbound('done', "UPDATE session_state SET value = '0'");
    await pass(302);
    await vi.waitFor(() => expect(records()).toMatchObject([{ event: 'asked' }, { event: 'was not working' }]));
    expect([up.get('done'), inbox('done').length]).toEqual([1, 1]);
  });

  it('stops nothing when its container is down at the stop time, says so, and can be asked again', async () => {
    await conversation('crashed');
    await work('crashed');
    await stop('crashed');
    await pass(299);
    up.delete('crashed');
    await pass(4);
    await vi.waitFor(() => expect(records()).toMatchObject([{ event: 'asked' }, { event: 'container was down' }]));
    expect(inbox('crashed')).toHaveLength(2);
    up.set('crashed', 2);
    expect(await stop('crashed')).toMatchObject({ ok: true });
  });

  it('stops it when it only looked idle for an instant at the stop time', async () => {
    await conversation('blink');
    await work('blink');
    await stop('blink');
    outbound('blink', "UPDATE processing_ack SET status = 'completed'");
    await pass(301);
    outbound('blink', "UPDATE processing_ack SET status = 'processing'");
    await pass(3);
    await vi.waitFor(() => expect(records()).toMatchObject([{ event: 'asked' }, { event: 'stopped' }]));
    // It went on with the job after all: a new stop can be asked for.
    expect(await stop('blink')).toMatchObject({ ok: true });
  });
});

describe('stopping a playground run', () => {
  it.each([
    ['run-a', 'stopped', { held: true }],
    ['run-b', 'stopped', { held: false, removed_at_hold: true }],
    ['run-c', 'ended by itself', { held: false }],
  ])(
    '%s: tells the conversation that started it, gives it its stop time and records: %s',
    async (id, event, result) => {
      await conversation('asker');
      let end!: (r: typeof result) => void;
      const run = addRun(id, new Promise((resolve) => (end = resolve)));
      const asked = Date.now();
      expect(await stop(id)).toMatchObject({ ok: true });
      expect(run.stopAt).toBe(asked + 300_000);
      expect(inbox('asker')).toMatchObject([
        {
          text: expect.stringMatching(
            new RegExp(`stopping playground run ${id}: .*in 300 seconds.*up to 3 minutes later`),
          ),
        },
      ]);
      end(result);
      await vi.waitFor(() => expect(records()).toMatchObject([{ event: 'asked' }, { event, by: 'the owner', id }]));
      // Still listed while its result is on its way.
      expect(await stop(id)).toMatchObject({ error: { message: expect.stringContaining('Nothing has changed') } });
      playgroundRuns.clear();
    },
  );
});

it('records a stop that failed', async () => {
  await conversation('asker');
  addRun('run-e', Promise.reject(new Error('docker is gone')));
  await stop('run-e');
  await vi.waitFor(() => expect(records()).toMatchObject([{ event: 'asked' }, { event: 'failed: docker is gone' }]));
});

describe('what is refused', () => {
  it('stops nothing that is idle, not listed, or asked for by nobody', async () => {
    await conversation('quiet');
    expect(JSON.stringify(await stop('quiet'))).toContain('is idle');
    expect(JSON.stringify(await stop('gone'))).toContain('is not on the list');
    expect(JSON.stringify(await ncl('running-stop-quiet'))).toContain('--by is required');
    expect(JSON.stringify(await ncl('running-stop', { by: 'the owner' }))).toContain('Name one entry');
    expect(inbox('quiet')).toEqual([]);
    expect(fs.existsSync(`${TEST_DIR}/running-stops.jsonl`)).toBe(false);
  });

  it('can ask again after a warning that could not be sent', async () => {
    await conversation('asker');
    const run = addRun('run-d', new Promise(() => {}));
    run.sessionId = 'missing';
    expect(await stop('run-d')).toMatchObject({ ok: false });
    expect(run.stopAt).toBeUndefined();
    run.sessionId = 'asker';
    expect(await stop('run-d')).toMatchObject({ ok: true });
  });

  it('is refused to an agent', async () => {
    await conversation('busy');
    await work('busy');
    const agent: CallerContext = { caller: 'agent', sessionId: 'busy', agentGroupId: 'seat', messagingGroupId: 'm' };
    for (const command of ['running-show', 'running-stop']) {
      expect(JSON.stringify(await ncl(command, { id: 'busy', by: 'x' }, agent))).toContain('operator-only');
    }
    expect(inbox('busy')).toHaveLength(1);
  });
});

describe("the board's requests", () => {
  const FOLDER = `${TEST_DIR}/board`;
  const FILE = `${FOLDER}/stop-requests.jsonl`;
  /** The one line both sides test: this reader, and the board's page that writes it. */
  const EXAMPLE = fs.readFileSync('.claude/skills/add-playground/resources/stop-request.example.jsonl', 'utf-8');
  const line = (id: string, stampedAgoS = 0) =>
    `${JSON.stringify({ ...JSON.parse(EXAMPLE), time: new Date(Date.now() - stampedAgoS * 1000).toISOString(), id })}\n`;
  const ask = (...lines: string[]) => fs.appendFileSync(FILE, lines.join(''));
  const startHost = () => startHostModules({} as Parameters<typeof startHostModules>[0]);
  /** A working conversation, a new one for each test: a stop time outlives its test. */
  let busy: string;
  let logged: MockInstance<typeof log.info>;
  /** What was logged for each request, and how many were skipped at each start. */
  const outcomes = () =>
    logged.mock.calls.flatMap(([message, data]) =>
      message === 'Stop request' ? [data!.outcome] : message === 'Taking stop requests' ? [data!.skipped] : [],
    );
  const ACTED = expect.stringMatching(/^acted on, stops at /);

  beforeEach(async () => {
    busy = `busy-${randomUUID()}`;
    settings.RUNNING_STOP_REQUESTS = FILE;
    fs.mkdirSync(FOLDER, { recursive: true });
    logged = vi.spyOn(log, 'info').mockClear();
    await conversation(busy);
    await work(busy);
  });
  afterEach(() => {
    delete settings.RUNNING_STOP_REQUESTS;
  });

  it('are not read until the setting names their file, and the list says when they are', async () => {
    delete settings.RUNNING_STOP_REQUESTS;
    const warned = vi.spyOn(log, 'warn').mockClear();
    await startHost();
    ask(line(busy));
    await pass(10);
    expect(await ncl('running-show')).not.toHaveProperty('data.requests_read_at', expect.anything());
    expect([outcomes(), inbox(busy).length, warned.mock.calls]).toEqual([[], 1, []]);

    settings.RUNNING_STOP_REQUESTS = FILE;
    fs.rmSync(FILE);
    await startHost();
    // On before the board's first request makes the file.
    expect(await ncl('running-show')).toHaveProperty('data.requests_read_at', new Date().toISOString());
    ask(line(busy));
    const read = new Date(Date.now() + 5000).toISOString();
    await pass(5);
    await vi.waitFor(() => expect(outcomes()).toEqual([0, ACTED]));
    expect(await ncl('running-show')).toHaveProperty('data.requests_read_at', read);
  });

  it('start the 5 minutes, at a time the host sets, in the name of the board and the login', async () => {
    const { time, id, login } = JSON.parse(EXAMPLE) as Record<string, string>;
    vi.setSystemTime(Date.parse(time) - 1000);
    await conversation(id);
    await work(id);
    await startHost();
    await pass(1);
    ask(EXAMPLE);
    await pass(4);
    await vi.waitFor(() => expect(outcomes()).toEqual([0, ACTED]));
    const stop_at = new Date(Date.parse(time) + 304_000).toISOString();
    expect(records()).toMatchObject([{ event: 'asked', by: `board (${login})`, id, stop_at }]);
    expect(inbox(id)).toMatchObject([{}, { text: expect.stringContaining('is stopping the job') }]);
  });

  it('act once each, and one that is refused or bad does not stop the next', async () => {
    await startHost();
    const unsigned = line(busy).replace('"login"', '"who"');
    ask(line('gone'), 'not json\n', unsigned, line(busy, -60), line(busy));
    await pass(5);
    const first = [0, expect.stringMatching(/^refused: gone is not on the list/), 'bad', 'bad', 'bad', ACTED];
    await vi.waitFor(() => expect(outcomes()).toEqual(first));
    await conversation('gone');
    await work('gone');
    await pass(10);
    expect(outcomes()).toEqual(first);
    ask(line('gone'));
    await pass(5);
    await vi.waitFor(() => expect(outcomes()).toEqual([...first, ACTED]));
  });

  it('do not act when they were there before the host started, or are over 20 seconds old', async () => {
    ask(line(busy, 1), line(busy, 90));
    await startHost();
    await pass(30);
    expect(outcomes()).toEqual([2]);
    // Read 5 seconds after it is written.
    ask(line(busy, 16));
    await pass(5);
    expect([outcomes(), inbox(busy).length]).toEqual([[2, 'too old'], 1]);
    ask(line(busy, 15));
    await pass(5);
    await vi.waitFor(() => expect(outcomes()).toEqual([2, 'too old', ACTED]));
  });

  it('wait for the end of their line', async () => {
    await startHost();
    const whole = line(busy);
    ask(whole.slice(0, 40));
    await pass(5);
    expect(outcomes()).toEqual([0]);
    ask(whole.slice(40));
    await pass(5);
    await vi.waitFor(() => expect(outcomes()).toEqual([0, ACTED]));
  });

  it('are read from the top when the file shrinks, the ones from before then skipped', async () => {
    await startHost();
    ask(line('gone'), line('gone'), line('gone'));
    await pass(5);
    await vi.waitFor(() => expect(outcomes()).toHaveLength(4));
    fs.writeFileSync(FILE, line(busy, 1));
    await pass(5);
    expect([outcomes().slice(4), inbox(busy).length]).toEqual([[1], 1]);
    ask(line(busy));
    await pass(5);
    await vi.waitFor(() => expect(outcomes().slice(4)).toEqual([1, ACTED]));
  });

  it('cannot be read at the start, or later: the host goes on, the list shows it, and they act once they can', async () => {
    const block = () => {
      fs.renameSync(FOLDER, `${FOLDER}.away`);
      fs.writeFileSync(FOLDER, 'a file where the folder should be');
    };
    const unblock = () => {
      fs.rmSync(FOLDER);
      fs.renameSync(`${FOLDER}.away`, FOLDER);
    };
    const warned = vi.spyOn(log, 'warn').mockClear();
    block();
    await startHost();
    expect(warned).toHaveBeenCalledWith('Could not read the stop requests', expect.anything());
    expect(await ncl('running-show')).not.toHaveProperty('data.requests_read_at', new Date().toISOString());
    unblock();
    ask(line(busy));
    await pass(5);
    await vi.waitFor(() => expect(outcomes()).toEqual([ACTED, 0]));

    const later = `later-${busy}`;
    await conversation(later);
    await work(later);
    ask(line(later));
    block();
    await pass(5);
    unblock();
    await pass(5);
    await vi.waitFor(() => expect(outcomes()).toEqual([ACTED, 0, ACTED]));
  });

  it("have no side door: nothing here can open the host's command socket or run `ncl`", () => {
    // Any import of a way to start a program, open a socket, or reach the command client, server or dispatcher.
    const SIDE_DOOR =
      /['"](node:)?(child_process|net|http)['"]|['"][./]*(socket-client|socket-server|dispatch|client)\.js['"]|\.sock\b/;
    const source = fs.readFileSync('src/cli/resources/running.ts', 'utf-8');
    expect(source).not.toMatch(SIDE_DOOR);
    for (const planted of [
      "import { execFile } from 'child_process';",
      "const net = await import('node:net');",
      "import { DEFAULT_SOCKET_PATH } from '../socket-client.js';",
      "import { dispatch } from '../dispatch.js';",
      "path.join(DATA_DIR, 'ncl.sock')",
    ]) {
      expect(`${source}${planted}\n`).toMatch(SIDE_DOOR);
    }
  });
});
