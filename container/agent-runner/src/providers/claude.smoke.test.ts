/**
 * The pinned Claude CLI, driven through the runner's own SDK call in bypass
 * mode, against a stub model on loopback that records every request. A marker
 * counts as "loaded" when its text appears in a request the CLI sends to the
 * model; the controls use the same reading.
 *
 * Runs only inside the agent image, with CLAUDE_SMOKE=1 and no network.
 * CLAUDE_SMOKE_CONTROL=1 runs the same file against a runner from before the
 * change, which still hands extra mounts to the CLI as added directories.
 */
import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { closeSessionDb, getOutboundDb, initTestSessionDb } from '../mailbox/sqlite/connection.js';
import { MEMORY_SESSION_HOOK } from '../memory/session-hook.js';
import '../provider-contracts/index.js';
import { registerProviderMemorySessionHook } from '../provider-contracts/realize.js';
import { createProvider } from './factory.js';
import './index.js';

const control = process.env.CLAUDE_SMOKE_CONTROL === '1';
// Everything the test writes is under `root`, never a seat's /workspace/agent,
// and the tool hooks' mailbox is in memory, never /workspace/outbound.db.
// Nothing touches the disk or the network until the gated suite's beforeAll.
const root = path.join(os.tmpdir(), `claude-smoke-${process.pid}`);
const cwd = path.join(root, 'agent');
const mount = path.join(root, 'extra', 'shared');
/** The production hook, pointed at the test's working folder instead of /workspace/agent. */
const memoryHook = { ...MEMORY_SESSION_HOOK, command: `${MEMORY_SESSION_HOOK.command} ${cwd}` };
const MEMORY_MARKER = 'MARKER_MEMORY_CONTEXT';

// ── the stub model ──

type Body = { messages?: Array<{ role: string; content: unknown }>; tools?: Array<{ name: string }> };
type Block = { type: 'text'; text: string } | { type: 'tool_use'; id: string; name: string; input: unknown };

let requests: string[] = [];
let script: Array<{ name: string; input: unknown }> = [];
/** The same for a helper: a conversation that opens with HELPER_PROMPT. */
let helperScript: typeof script = [];
/** A request carrying this text is refused with a 400, which the CLI does not retry. */
let refuse: string | undefined;

function sse(blocks: Block[], stopReason: string): string {
  const events: unknown[] = [
    {
      type: 'message_start',
      message: {
        id: 'msg_stub',
        type: 'message',
        role: 'assistant',
        model: 'claude-stub',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
  ];
  blocks.forEach((block, index) => {
    if (block.type === 'text') {
      events.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
      events.push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } });
    } else {
      events.push({ type: 'content_block_start', index, content_block: { ...block, input: {} } });
      events.push({
        type: 'content_block_delta',
        index,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
      });
    }
    events.push({ type: 'content_block_stop', index });
  });
  events.push({
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: 1 },
  });
  events.push({ type: 'message_stop' });
  return events.map((e) => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
}

/** The next scripted tool call is chosen by how many tool calls the conversation already holds. */
function reply(body: Body): Response {
  const toolCalls = (body.messages ?? [])
    .filter((m) => m.role === 'assistant' && Array.isArray(m.content))
    .flatMap((m) => m.content as Array<{ type: string }>)
    .filter((b) => b.type === 'tool_use').length;
  const main = body.tools?.some((t) => t.name === 'Read');
  const helper = JSON.stringify(body.messages?.[0] ?? '').includes('HELPER_PROMPT');
  const step = main ? (helper ? helperScript : script)[toolCalls] : undefined;
  const blocks: Block[] = step
    ? [{ type: 'tool_use', id: `toolu_${toolCalls}`, name: step.name, input: step.input }]
    : [{ type: 'text', text: 'done' }];
  return new Response(sse(blocks, step ? 'tool_use' : 'end_turn'), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

let server: ReturnType<typeof Bun.serve>;

function serveStub(): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== '/v1/messages') return Response.json({});
      const text = await request.text();
      requests.push(text);
      if (refuse && text.includes(refuse)) {
        return Response.json(
          { type: 'error', error: { type: 'invalid_request_error', message: 'stub refusal' } },
          { status: 400 },
        );
      }
      return reply(JSON.parse(text) as Body);
    },
  });
}

// ── the plants ──

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/**
 * An instruction file, skill, command and subagent at `dir`, each carrying
 * `MARKER_<tag>_<KIND>`, as Write tool calls: a seat plants them itself.
 */
function fourPlants(dir: string, tag: string) {
  const markers = {
    instruction: `MARKER_${tag}_INSTRUCTION`,
    skill: `MARKER_${tag}_SKILL`,
    command: `MARKER_${tag}_COMMAND`,
    subagent: `MARKER_${tag}_SUBAGENT`,
  };
  const lower = tag.toLowerCase();
  const files = [
    [path.join(dir, 'CLAUDE.md'), `${markers.instruction}\n`],
    [
      path.join(dir, '.claude', 'skills', `${lower}-skill`, 'SKILL.md'),
      `---\nname: ${lower}-skill\ndescription: ${markers.skill}\n---\n\nBody.\n`,
    ],
    [
      path.join(dir, '.claude', 'commands', `${lower}-command.md`),
      `---\ndescription: ${markers.command}\n---\n\nBody.\n`,
    ],
    [
      path.join(dir, '.claude', 'agents', `${lower}-agent.md`),
      `---\nname: ${lower}-agent\ndescription: ${markers.subagent}\n---\n\nBody.\n`,
    ],
  ];
  const writes = files.map(([file_path, content]) => ({ name: 'Write', input: { file_path, content } }));
  return { markers, writes };
}

const top = fourPlants(mount, 'TOP');
const down = fourPlants(path.join(mount, 'sub'), 'DOWN');
// Control (ii): loading on touch below the working directory.
const nested = { instruction: 'MARKER_NESTED_INSTRUCTION', skill: 'MARKER_NESTED_SKILL' };
const BESIDE = 'BESIDE_FILE_CONTENT';

function writeFixtures(): void {
  write(path.join(mount, 'data.txt'), 'before\n');
  write(path.join(mount, 'sub', 'data.txt'), 'down\n');
  write(path.join(cwd, 'nested', 'CLAUDE.md'), `${nested.instruction}\n`);
  write(
    path.join(cwd, 'nested', '.claude', 'skills', 'nested-skill', 'SKILL.md'),
    `---\nname: nested-skill\ndescription: ${nested.skill}\n---\n\nBody.\n`,
  );
  write(path.join(cwd, 'nested', 'beside.txt'), `${BESIDE}\n`);
  write(path.join(cwd, 'memory', 'index.md'), `# Memory Index\n\n${MEMORY_MARKER}\n`);
  write(path.join(cwd, 'memory', 'system', 'definition.md'), '# Definition\n');
}

// A repository with its own instruction file and skill, cloned by the session
// into a scratch mount: an extra mount beside the working folder, like
// /workspace/extra/scratch beside /workspace/agent.
const scratch = { instruction: 'MARKER_SCRATCH_INSTRUCTION', skill: 'MARKER_SCRATCH_SKILL' };
const origin = path.join(root, 'origin');
const clone = path.join(root, 'extra', 'scratch', 'run-1', 'src');

function writeOrigin(): void {
  write(path.join(origin, 'CLAUDE.md'), `${scratch.instruction}\n`);
  write(
    path.join(origin, '.claude', 'skills', 'scratch-skill', 'SKILL.md'),
    `---\nname: scratch-skill\ndescription: ${scratch.skill}\n---\n\nBody.\n`,
  );
  write(path.join(origin, 'beside.txt'), 'SCRATCH_BESIDE\n');
  const git = (...args: string[]) => execFileSync('git', ['-C', origin, ...args]);
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'FIXTURE_COMMIT');
}

// The session touches the nested folder, then reads, edits and writes in the
// mount and one folder down with the file tools, and views and writes with the shell.
const touchScript = [
  { name: 'Read', input: { file_path: path.join(cwd, 'nested', 'beside.txt') } },
  { name: 'Read', input: { file_path: path.join(mount, 'data.txt') } },
  { name: 'Edit', input: { file_path: path.join(mount, 'data.txt'), old_string: 'before', new_string: 'edited' } },
  { name: 'Write', input: { file_path: path.join(mount, 'written.txt'), content: 'written\n' } },
  { name: 'Read', input: { file_path: path.join(mount, 'sub', 'data.txt') } },
  {
    name: 'Edit',
    input: { file_path: path.join(mount, 'sub', 'data.txt'), old_string: 'down', new_string: 'down edited' },
  },
  { name: 'Write', input: { file_path: path.join(mount, 'sub', 'written.txt'), content: 'written\n' } },
  {
    name: 'Bash',
    input: {
      command: `cat ${mount}/data.txt ${mount}/sub/data.txt && echo shell > ${mount}/shell.txt`,
      description: 'view',
    },
  },
];

// ── one session ──

/** Settings as a seat had them before the change: the added-directory instruction switch on. */
const SEAT_SETTINGS = JSON.stringify({
  autoMemoryEnabled: false,
  env: { CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' },
});

/** A seat's home: its own Claude config folder. */
function newSeat(settings = SEAT_SETTINGS): string {
  const home = fs.mkdtempSync(path.join(root, 'seat-'));
  fs.writeFileSync(path.join(home, 'settings.json'), settings);
  return home;
}

/** The provider as the runner builds it, pointed at the stub and the seat's home. */
function seatProvider(home: string) {
  const provider = createProvider('claude', {
    env: {
      ...process.env,
      CLAUDE_CONFIG_DIR: home,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`,
      ANTHROPIC_API_KEY: 'stub',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    },
    // Read only by the runner from before the change.
    ...({ additionalDirectories: [mount] } as object),
  });
  const previousHome = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = home;
  registerProviderMemorySessionHook('claude', provider, memoryHook);
  process.env.CLAUDE_CONFIG_DIR = previousHome;
  return provider;
}

async function session(
  prompts: string[],
  steps: typeof script,
  home = newSeat(),
  continuation?: string,
): Promise<{ requests: string[]; results: Array<{ isError?: boolean; text?: string | null }>; continuation?: string }> {
  requests = [];
  script = steps;
  const query = seatProvider(home).query({ prompt: prompts[0], cwd, continuation });
  const results: Array<{ isError?: boolean; text?: string | null }> = [];
  for await (const event of query.events) {
    if (event.type === 'init') continuation = event.continuation;
    if (event.type !== 'result') continue;
    results.push(event);
    if (results.length === prompts.length) break;
    query.push(prompts[results.length]);
  }
  query.end();
  query.abort();
  return { requests: [...requests], results, continuation };
}

/**
 * The first result of a session whose model calls a slow tool, and the
 * requests it sent. With `push`, a second prompt goes in once the model has
 * been asked, so it arrives while the tool runs. With `refused`, the model
 * refuses the request that carries the pushed prompt.
 */
async function firstResultOfSlowTurn(
  push: boolean,
  refused = false,
): Promise<{ requests: string[]; answeredInputs?: number; isError?: boolean }> {
  requests = [];
  script = [{ name: 'Bash', input: { command: 'sleep 3', description: 'wait' } }];
  refuse = refused ? 'FOLDED_PROMPT' : undefined;
  const query = seatProvider(newSeat()).query({ prompt: 'SLOW_PROMPT', cwd });
  let pushed = !push;
  try {
    for await (const event of query.events) {
      if (!pushed && requests.some((b) => b.includes('SLOW_PROMPT'))) {
        query.push('FOLDED_PROMPT');
        pushed = true;
      }
      if (event.type === 'result') {
        return { requests: [...requests], answeredInputs: event.answeredInputs, isError: event.isError };
      }
    }
    throw new Error('stream ended with no result');
  } finally {
    query.end();
    query.abort();
  }
}

/**
 * A session whose first turn leaves `step` running for a few seconds, up to the
 * end of the turn the CLI starts by itself after it: each running-work count and
 * each result, in order. A second prompt goes in once the first is answered.
 */
async function leaveRunning(step: (typeof script)[number]): Promise<Array<number | 'result'>> {
  script = [step];
  helperScript = [{ name: 'Bash', input: { command: 'sleep 4', description: 'wait' } }];
  const query = seatProvider(newSeat()).query({ prompt: 'LEAVE_IT', cwd });
  const seen: Array<number | 'result'> = [];
  let results = 0;
  try {
    for await (const event of query.events) {
      if (event.type === 'result') {
        seen.push('result');
        if (++results === 1) query.push('WARNING');
      } else if (event.type === 'running_work') {
        seen.push(event.count);
        if (results === 3) return seen;
      }
    }
    throw new Error(`stream ended after ${seen.join()}`);
  } finally {
    query.end();
    query.abort();
  }
}

/** The CLI's own transcript of a session. */
const transcriptPath = (home: string, sessionId: string) =>
  path.join(home, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`);
const loaded = (bodies: string[], marker: string) => bodies.some((b) => b.includes(marker));
const occurrences = (body: string, marker: string) => body.split(marker).length - 1;
/** The first request carrying `prompt` as user text. */
const requestFor = (bodies: string[], prompt: string) => bodies.find((b) => b.includes(prompt))!;

(process.env.CLAUDE_SMOKE === '1' ? describe : describe.skip)('pinned Claude CLI through the runner', () => {
  const conversationsDir = process.env.NANOCLAW_CONVERSATIONS_DIR;
  let outbound: Database;
  beforeAll(() => {
    ({ outbound } = initTestSessionDb());
    writeFixtures();
    writeOrigin();
    server = serveStub();
    // Compaction archives the conversation; keep that under `root` too.
    process.env.NANOCLAW_CONVERSATIONS_DIR = path.join(root, 'conversations');
  });
  afterAll(() => {
    if (conversationsDir === undefined) delete process.env.NANOCLAW_CONVERSATIONS_DIR;
    else process.env.NANOCLAW_CONVERSATIONS_DIR = conversationsDir;
    server.stop(true);
    closeSessionDb();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('loads nothing from an extra mount; files there are still read, edited and written (3a)', async () => {
    // The planting seat writes the eight plants with its own Write tool.
    const planter = newSeat();
    const planted = await session(['PLANT'], [...top.writes, ...down.writes], planter);
    expect(planted.results[0].isError).toBeFalsy();
    expect(fs.readFileSync(path.join(mount, 'CLAUDE.md'), 'utf-8')).toBe(`${top.markers.instruction}\n`);

    for (const [seat, home] of [
      ['another seat', newSeat()],
      ['the planting seat, next session', planter],
    ]) {
      const { requests: bodies, results } = await session(['LAUNCH'], touchScript, home);
      expect(results[0].isError).toBeFalsy();
      const launch = requestFor(bodies, 'LAUNCH');
      const afterTouch = bodies.slice(bodies.indexOf(requestFor(bodies, BESIDE)));

      // (ii) the touch control: absent at launch, loaded once the session reads beside them.
      for (const marker of Object.values(nested)) {
        expect([seat, marker, loaded([launch], marker), loaded(afterTouch, marker)]).toEqual([
          seat,
          marker,
          false,
          true,
        ]);
      }
      // (i) the control loads the four at the top at launch; (iii) with the change, no request carries them.
      for (const [kind, marker] of Object.entries(top.markers)) {
        expect([seat, kind, loaded(control ? [launch] : bodies, marker)]).toEqual([seat, kind, control]);
      }
      // (iv) one folder down: recorded under the control, none loaded with the change.
      for (const [kind, marker] of Object.entries(down.markers)) {
        if (control) console.log(`control, one folder down, ${kind}: loaded=${loaded(bodies, marker)}`);
        else expect([seat, kind, loaded(bodies, marker)]).toEqual([seat, kind, false]);
      }
      // (v) the file tools and the shell reached the mount with no denial.
      expect(bodies.some((b) => b.includes('"is_error":true'))).toBe(false);
      expect(fs.readFileSync(path.join(mount, 'data.txt'), 'utf-8')).toBe('edited\n');
      expect(fs.readFileSync(path.join(mount, 'written.txt'), 'utf-8')).toBe('written\n');
      expect(fs.readFileSync(path.join(mount, 'shell.txt'), 'utf-8')).toBe('shell\n');
      expect(loaded(bodies, 'down\\n')).toBe(true);
      expect(fs.readFileSync(path.join(mount, 'sub', 'data.txt'), 'utf-8')).toBe('down edited\n');
      fs.writeFileSync(path.join(mount, 'data.txt'), 'before\n');
      fs.writeFileSync(path.join(mount, 'sub', 'data.txt'), 'down\n');
    }
    // The tool hooks wrote to the in-memory mailbox, and cleared the tool after the last call.
    expect(getOutboundDb()).toBe(outbound);
    expect(outbound.prepare('SELECT current_tool FROM container_state WHERE id = 1').get()).toEqual({
      current_tool: null,
    });
  }, 180_000);

  // Anyone in the seat's chat can type it. The seat watch (src/seat-watch.ts on the host) leaves extra
  // mounts out because nothing in them loads; a CLI that takes the command fails here.
  it('refuses to make an extra mount an added directory with /add-dir', async () => {
    const { results } = await session([`/add-dir ${mount}`], []);
    expect(results[0].text).toBe("/add-dir isn't available in this environment.");
  }, 120_000);

  it('loads nothing from a clone in a scratch mount, before or after a compaction, edits and git', async () => {
    const home = newSeat();
    const inClone = (file: string) => path.join(clone, file);

    // Clone, then a Read and a shell view beside the markers. The control is the first case's (ii).
    const touched = await session(
      ['TOUCH'],
      [
        { name: 'Bash', input: { command: `git clone -q ${origin} ${clone}`, description: 'clone' } },
        { name: 'Read', input: { file_path: inClone('beside.txt') } },
        { name: 'Bash', input: { command: `cd ${clone} && cat beside.txt`, description: 'view' } },
      ],
      home,
    );
    expect(touched.continuation).toBeTruthy();
    const compacted = await session(['/compact', 'AFTER_COMPACT'], [], home, touched.continuation);
    expect(loaded(compacted.requests, 'TOUCH')).toBe(true);
    expect(compacted.continuation).toBeTruthy();
    // The file tools and git in the clone, then the delete from the working folder.
    const worked = await session(
      ['WORK'],
      [
        { name: 'Read', input: { file_path: inClone('beside.txt') } },
        { name: 'Edit', input: { file_path: inClone('beside.txt'), old_string: 'SCRATCH', new_string: 'EDITED' } },
        { name: 'Write', input: { file_path: inClone('new.txt'), content: 'new\n' } },
        { name: 'Bash', input: { command: `git -C ${clone} status --short`, description: 'status' } },
        { name: 'Bash', input: { command: `cd ${clone} && git log --format=%s`, description: 'log' } },
        { name: 'Bash', input: { command: `cd ${cwd} && rm -rf ${clone}`, description: 'delete' } },
      ],
      home,
      compacted.continuation,
    );
    // Compaction removed TOUCH; the prompt after it shows the work resumed the compacted session.
    expect(loaded(worked.requests, 'AFTER_COMPACT')).toBe(true);

    // The scratch markers: not loaded after the touches and the compaction, and still not after the work.
    for (const marker of Object.values(scratch)) {
      expect([marker, loaded([...touched.requests, ...compacted.requests], marker)]).toEqual([marker, false]);
      expect([marker, loaded(worked.requests, marker)]).toEqual([marker, false]);
    }
    // Every tool ran with no denial: git saw the edit and the write, and the clone is gone.
    const all = [...touched.requests, ...compacted.requests, ...worked.requests];
    expect(all.some((b) => b.includes('"is_error":true'))).toBe(false);
    expect(loaded(worked.requests, 'M beside.txt')).toBe(true);
    expect(loaded(worked.requests, '?? new.txt')).toBe(true);
    expect(loaded(worked.requests, 'FIXTURE_COMMIT')).toBe(true);
    expect(fs.existsSync(clone)).toBe(false);
  }, 300_000);

  // In production /clear is the runner dropping the continuation, so the next
  // query is a startup. /compact dispatches only as a resumed query's first
  // input, the way the poll loop sends it.
  it('brings memory context once at startup and once after compaction (criterion 1)', async () => {
    const home = newSeat();
    const first = await session(['FIRST_PROMPT'], [], home);
    expect(occurrences(requestFor(first.requests, 'FIRST_PROMPT'), MEMORY_MARKER)).toBe(1);

    expect(first.continuation).toBeTruthy();
    const { requests: bodies } = await session(['/compact', 'AFTER_COMPACT'], [], home, first.continuation);
    // The compaction request carries the first session's prompt: this query resumed it.
    expect(loaded(bodies, 'FIRST_PROMPT')).toBe(true);
    const after = requestFor(bodies, 'AFTER_COMPACT');
    expect(after.includes('FIRST_PROMPT')).toBe(false);
    expect(occurrences(after, MEMORY_MARKER)).toBe(1);
    // The flag the conversation archive leaves summaries out by.
    expect(fs.readFileSync(transcriptPath(home, first.continuation!), 'utf-8')).toContain('"isCompactSummary":true');

    // What the CLI wrote by itself where the host's seat watch looks. A CLI that writes another name fails here:
    // add it to `cliOwnFiles` in the host's src/provider-contracts/claude.ts, or the watch reports it as the seat's.
    const written = ['skills', 'agents', 'commands', 'plugins'].flatMap((folder) =>
      fs
        .globSync(`${folder}/**`, { cwd: home, withFileTypes: true })
        .filter((entry) => !entry.isDirectory())
        .map((entry) => path.relative(home, path.join(entry.parentPath, entry.name))),
    );
    const own = /^plugins\/(plugin-directory-cache-|store\/cc-plugin-agents-md_builtin-)[^/]*$/;
    expect(written.length).toBeGreaterThan(0);
    expect(written.filter((file) => !own.test(file))).toEqual([]);
  }, 180_000);

  it('completes a turn with a corrupt user settings file (criterion 2)', async () => {
    const { results } = await session(['CORRUPT'], [], newSeat('{"hooks":'));
    expect(results[0].isError).toBeFalsy();
  }, 120_000);

  // The CLI folds a prompt pushed during a tool call into the running turn and
  // answers both with one result; the poll loop settles both on that count.
  // A CLI that stops listing the inputs it answered fails here.
  it('counts a prompt pushed while a tool runs as answered by the running turn', async () => {
    const folded = await firstResultOfSlowTurn(true);
    expect([loaded(folded.requests, 'FOLDED_PROMPT'), folded.answeredInputs]).toEqual([true, 2]);
    const alone = await firstResultOfSlowTurn(false);
    expect(alone.answeredInputs).toBeUndefined();
  }, 120_000);

  // The conversation archive reads the CLI's own transcript format. A CLI that
  // records a mid-turn message or its queue another way fails here.
  it('archives a message sent mid-turn by the end of the turn, and names one the archive lacks', async () => {
    const home = newSeat();
    const conversations = process.env.NANOCLAW_CONVERSATIONS_DIR!;
    fs.rmSync(conversations, { recursive: true, force: true });
    const archived = () => {
      const files = fs.readdirSync(conversations);
      expect(files).toHaveLength(1);
      return fs.readFileSync(path.join(conversations, files[0]), 'utf-8');
    };
    const early = '<message id="1" sender="A">EARLY</message>';
    const midTurn = '<message id="2" sender="A">MID_TURN</message>';
    requests = [];
    script = [{ name: 'Bash', input: { command: 'sleep 3', description: 'wait' } }];
    const previousHome = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = home;
    const errors = spyOn(console, 'error');
    const provider = seatProvider(home);
    const query = provider.query({ prompt: early, cwd });
    try {
      let continuation = '';
      let pushed = false;
      for await (const event of query.events) {
        if (event.type === 'init') continuation = event.continuation;
        if (!pushed && loaded(requests, 'EARLY')) {
          query.push(midTurn);
          pushed = true;
        }
        if (event.type === 'running_work' && event.count === 0) break; // the first event after the result
      }
      expect(archived()).toContain(`**User**: ${early}\n\n**User**: ${midTurn}\n\n**Assistant**: done`);

      const transcript = transcriptPath(home, continuation);
      const lines = fs.readFileSync(transcript, 'utf-8').split('\n');
      const start = () => {
        errors.mockClear();
        provider.maybeRotateContinuation!(continuation, cwd);
        return errors.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('not in the archive'));
      };
      expect(start()).toEqual([]);
      fs.writeFileSync(transcript, lines.filter((line) => !line.includes('"queued_command"')).join('\n'));
      expect(start()).toEqual([expect.stringMatching(/: 2$/)]);
    } finally {
      errors.mockRestore();
      query.end();
      query.abort();
      if (previousHome === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previousHome;
    }
  }, 120_000);

  // The host counts a seat as working on these (docs/db-session.md, session_state). A CLI that
  // stops sending `background_tasks_changed`, or an `init` for each turn, fails here.
  it.each([
    [
      'helper',
      {
        name: 'Agent',
        input: {
          description: 'help',
          prompt: 'HELPER_PROMPT',
          subagent_type: 'general-purpose',
          run_in_background: true,
        },
      },
    ],
    ['command', { name: 'Bash', input: { command: 'sleep 4', description: 'wait', run_in_background: true } }],
  ])(
    'counts a background %s until it ends, then the turn on its result',
    async (_kind, step) => {
      expect(await leaveRunning(step)).toEqual([
        ...[1, 2, 'result', 1], // the turn, the turn and the task, the answer, the task alone
        ...[2, 'result', 1], // a message is answered while the task runs
        ...[0, 1, 'result', 0], // the task ends, and the CLI takes a turn on its result
      ] as Array<number | 'result'>);
    },
    60_000,
  );

  // The runner settles a failed fold on the same count.
  it('counts a folded prompt on the result of a turn the model then refuses', async () => {
    const refused = await firstResultOfSlowTurn(true, true);
    expect([loaded(refused.requests, 'FOLDED_PROMPT'), refused.isError, refused.answeredInputs]).toEqual([
      true,
      true,
      2,
    ]);
  }, 120_000);
});
