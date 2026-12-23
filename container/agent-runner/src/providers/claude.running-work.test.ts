import { afterEach, beforeEach, expect, it, mock } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

// What the provider reports as running (`running_work`), from scripted SDK
// messages. claude.smoke.test.ts shows the pinned CLI sending these.

let messages: unknown[] = [];
mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  query: () =>
    (async function* () {
      yield* messages;
    })(),
}));

await import('./index.js');
await import('../provider-contracts/index.js');
const { createProvider } = await import('./factory.js');
const { MEMORY_SESSION_HOOK } = await import('../memory/session-hook.js');

let tmp: string;
let prevHome: string | undefined;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-running-work-'));
  prevHome = process.env.HOME;
  process.env.HOME = tmp;
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  fs.rmSync(tmp, { recursive: true, force: true });
});

it('leaves out the tasks the SDK marks as not activity', async () => {
  messages = [
    { type: 'system', subtype: 'init', session_id: 'sess-1' },
    { type: 'result', subtype: 'success', result: 'ok' },
    {
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [
        { task_id: 'a', task_type: 'local_agent', description: 'helper' },
        { task_id: 'b', task_type: 'local_bash', description: 'command' },
        { task_id: 'c', task_type: 'local_bash', description: 'watcher', ambient: true },
      ],
    },
  ];
  const provider = createProvider('claude');
  provider.registerMemorySessionHook(MEMORY_SESSION_HOOK);
  const counts: number[] = [];
  for await (const event of provider.query({ prompt: 'hi', cwd: tmp }).events) {
    if (event.type === 'running_work') counts.push(event.count);
  }
  expect(counts).toEqual([1, 0, 2]);
});
