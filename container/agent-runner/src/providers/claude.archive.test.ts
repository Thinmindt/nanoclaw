import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import type { ProviderEvent } from './types.js';

// When the conversation archive is written: after each turn's result, when a
// turn ends without one, and as a runner starts on an earlier session. The SDK
// is a script that writes the transcript the way the CLI does, then yields.

let script: () => AsyncGenerator<unknown>;
mock.module('@anthropic-ai/claude-agent-sdk', () => ({ query: () => script() }));

await import('./index.js');
await import('../provider-contracts/index.js');
const { createProvider } = await import('./factory.js');
const { MEMORY_SESSION_HOOK } = await import('../memory/session-hook.js');

const SESSION = '0a1b2c3d-1111-2222-3333-444444444444';
const INIT = { type: 'system', subtype: 'init', session_id: SESSION };
const RESULT = { type: 'result', subtype: 'success', result: 'ok' };
const KEYS = ['HOME', 'CLAUDE_CONFIG_DIR', 'NANOCLAW_CONVERSATIONS_DIR'];

let tmp: string;
let conversations: string;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of KEYS) savedEnv[key] = process.env[key];
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-archive-'));
  conversations = path.join(tmp, 'conversations');
  process.env.HOME = tmp;
  delete process.env.CLAUDE_CONFIG_DIR;
  process.env.NANOCLAW_CONVERSATIONS_DIR = conversations;
});

afterEach(() => {
  for (const key of KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

function append(...entries: object[]): void {
  const dir = path.join(tmp, '.claude', 'projects', '-workspace-agent');
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, `${SESSION}.jsonl`), entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
}

const user = (content: string) => ({ type: 'user', timestamp: new Date().toISOString(), message: { content } });
const enqueue = (content: string) => ({ type: 'queue-operation', operation: 'enqueue', content });
const message = (id: number) => `<message id="${id}" sender="A">text ${id}</message>`;

/** The archives' text, or undefined when there is none. */
function archived(): string | undefined {
  if (!fs.existsSync(conversations)) return undefined;
  return fs
    .readdirSync(conversations)
    .map((file) => fs.readFileSync(path.join(conversations, file), 'utf-8'))
    .join('');
}

/** What `run` logged. */
async function logsOf(run: () => unknown): Promise<string[]> {
  const errors = spyOn(console, 'error').mockImplementation(() => {});
  try {
    await run();
    return errors.mock.calls.map(([line]) => String(line));
  } finally {
    errors.mockRestore();
  }
}

function newQuery() {
  const provider = createProvider('claude');
  provider.registerMemorySessionHook(MEMORY_SESSION_HOOK);
  return provider.query({ prompt: 'hi', cwd: tmp });
}

async function drain(onEvent: (event: ProviderEvent) => void): Promise<void> {
  for await (const event of newQuery().events) onEvent(event);
}

describe('archive at the end of a turn', () => {
  it('holds every message of the turn once the result has been handled, with no compaction', async () => {
    script = async function* () {
      yield INIT;
      append(user(message(1)), enqueue(message(2)), {
        type: 'attachment',
        attachment: { type: 'queued_command', prompt: message(2), commandMode: 'prompt' },
      });
      append(enqueue(message(4))); // still waiting for a turn of its own, so not reported
      yield RESULT;
      yield { type: 'system', subtype: 'other' };
      append(user(message(3)));
    };
    const seen: Array<[string, string | undefined]> = [];
    const logs = await logsOf(() => drain((event) => seen.push([event.type, archived()])));
    // One archive, and no word of the waiting message.
    expect(logs).toEqual([
      expect.stringContaining('Archived conversation to'),
      expect.stringContaining('Query completed'),
    ]);

    const atResult = seen.findIndex(([type]) => type === 'result');
    expect(seen[atResult][1]).toBeUndefined(); // the reply goes out first
    expect(seen[atResult + 1][1]).toContain(message(1));
    expect(seen[atResult + 1][1]).toContain(message(2));
    // The stream's end adds nothing after a turn that had its result.
    expect(archived()).not.toContain(message(3));
  });

  it('is written for a turn that breaks before its result', async () => {
    script = async function* () {
      yield INIT;
      append(user(message(1)));
      throw new Error('stream broke');
    };
    await expect(drain(() => {})).rejects.toThrow('stream broke');
    expect(archived()).toContain(message(1));
  });

  it('is written for a turn cut off by an abort, as /clear does, and names a message still queued', async () => {
    script = async function* () {
      yield INIT;
      append(user(message(1)), enqueue(message(2)));
      yield { type: 'system', subtype: 'other' };
    };
    const query = newQuery();
    const logs = await logsOf(async () => {
      for await (const event of query.events) if (event.type === 'init') query.abort();
    });
    expect(archived()).toContain(message(1));
    expect(logs).toContain(`[claude-provider] Queued messages not in the archive of ${SESSION}: 2`);
  });

  it('logs a failed archive and keeps answering', async () => {
    fs.writeFileSync(conversations, 'not a directory');
    script = async function* () {
      for (const id of [1, 2]) {
        yield INIT;
        append(user(message(id)));
        yield RESULT;
      }
    };
    let results = 0;
    const logs = await logsOf(() => drain((event) => (results += event.type === 'result' ? 1 : 0)));
    expect(results).toBe(2);
    expect(logs.filter((line) => line.includes('Failed to archive transcript'))).toHaveLength(2);
  });
});

describe('archive as a runner starts on an earlier session', () => {
  it('is written before the first turn, and names a queued message that is not in it', async () => {
    const start = async () => {
      const logs = await logsOf(() =>
        expect(createProvider('claude').maybeRotateContinuation!(SESSION, tmp)).toBeNull(),
      );
      return logs.filter((line) => line.startsWith('[claude-provider] Queued'));
    };
    append(user(`${message(1)}\n${message(2)}`), enqueue(message(1)), enqueue(message(2)));
    expect(await start()).toEqual([]);
    expect(archived()).toContain(message(2));

    append(enqueue(`${message(2)}\n${message(3)}`));
    expect(await start()).toEqual([`[claude-provider] Queued messages not in the archive of ${SESSION}: 3`]);
  });
});
