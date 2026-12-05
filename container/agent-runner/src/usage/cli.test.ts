import { describe, expect, it } from 'bun:test';
import path from 'path';

import { setContinuation } from '../db/session-state.js';
import { initTestSessionDb } from '../mailbox/sqlite/connection.js';
import { formatSession, mailboxContinuation, tokenUsage, type TokenUsageInput } from './cli.js';

// The fixtures folder is laid out as a Claude config folder with two project folders, as
// a live seat has: projects/-workspace-extra-workbench holds session ...0001 (two subagent
// transcripts, one nested under workflows/, and a rotated earlier file), and
// projects/-workspace-agent holds session ...0002 (damaged lines, no subagents of its own)
// beside a subagent of another session, ...0003. The session with subagents sits in the
// second folder, so its transcript and its subagents must both be found where it is, not
// in -workspace-agent; and ...0002 must not count ...0003's subagent.
const configDir = path.join(import.meta.dir, 'fixtures');
const CLEAN = '5e55a0d0-0000-4000-8000-000000000001';
const DAMAGED = '5e55a0d0-0000-4000-8000-000000000002';

function input(overrides: Partial<TokenUsageInput>): TokenUsageInput {
  return {
    args: ['--session'],
    configDir,
    continuation: async () => undefined,
    envSessionId: undefined,
    timezone: 'America/Los_Angeles',
    ...overrides,
  };
}

// In every fixture body: user and assistant text, thinking, tool input and result,
// the compact summary, subagent prompts and the half-written line.
const MARKER = 'MARKER-152';

describe('token-usage --session', () => {
  it('reads the continuation row first and shows the main thread and subagents apart, from a second project folder, rotated files left out', async () => {
    const result = await tokenUsage(input({ continuation: async () => CLEAN, envSessionId: DAMAGED }));

    expect(result).toEqual({
      code: 0,
      text: [
        `Session ${CLEAN}, calls from 2026-12-05 00:00 to 2026-12-05 01:05 (America/Los_Angeles): raw token counts (no weighting, no pricing)`,
        'Main thread: calls 3; input 7, output 195, cache write 2,800, cache read 34,500',
        'Subagents (2 transcripts): calls 2; input 8, output 140, cache write 1,700, cache read 8,000',
      ].join('\n'),
    });
  });

  it('falls back to CLAUDE_CODE_SESSION_ID and warns about entries it could not read', async () => {
    const result = await tokenUsage(input({ args: [], envSessionId: DAMAGED }));

    expect(result).toEqual({
      code: 0,
      text: [
        `Session ${DAMAGED}, calls from 2026-12-05 02:00 to 2026-12-05 02:00 (America/Los_Angeles): raw token counts (no weighting, no pricing)`,
        'Main thread: calls 2; input 3, output 30, cache write 100, cache read 3,000',
        'Subagents (0 transcripts): calls 0; input 0, output 0, cache write 0, cache read 0',
        'Warning: unparsable lines 1, assistant entries without a message id or usage 4, usage objects missing a bucket 1; the counts above may be short',
      ].join('\n'),
    });
  });

  it('says so in the header when the session has no calls yet', () => {
    const empty = { calls: [], unparsableLines: 0, entriesWithoutIdOrUsage: 0, usageMissingBucket: 0 };

    expect(formatSession(CLEAN, empty, [], 'America/Los_Angeles').split('\n')[0]).toBe(
      `Session ${CLEAN}, no calls yet: raw token counts (no weighting, no pricing)`,
    );
  });

  it.each([
    ['an argument it does not know', { args: ['--turn'] }, 'usage: bun /app/src/usage/cli.ts [--session]'],
    [
      'no Claude projects folder (a Codex seat)',
      { configDir: path.join(configDir, 'none') },
      'no Claude projects folder at',
    ],
    [
      'a mailbox that cannot be read',
      {
        continuation: async (): Promise<string | undefined> => {
          throw new Error('database is locked');
        },
        envSessionId: CLEAN,
      },
      'cannot read the mailbox: Error: database is locked',
    ],
    ['no session id', {}, 'no current session'],
    ['no transcript for the session', { envSessionId: 'not-a-session' }, 'no transcript for session not-a-session'],
  ])('exits nonzero with one line on %s', async (_case, overrides, expected) => {
    const result = await tokenUsage(input(overrides));

    expect(result.code).toBe(1);
    expect(result.text).toContain(expected);
    expect(result.text.split('\n')).toHaveLength(1);
  });

  it('never prints text from the transcript bodies', async () => {
    const outputs = await Promise.all([
      tokenUsage(input({ envSessionId: CLEAN })),
      tokenUsage(input({ envSessionId: DAMAGED })),
    ]);

    for (const { text } of outputs) expect(text).not.toContain(MARKER);
  });

  it('reads the continuation:claude row through the mailbox', async () => {
    initTestSessionDb();
    setContinuation('claude', CLEAN);

    expect(await mailboxContinuation()).toBe(CLEAN);
  });

  it('registers the real mailbox when run as a command', async () => {
    // Tests preload the modules (bunfig.toml), so only the source shows the import.
    expect(await Bun.file(new URL('./cli.ts', import.meta.url)).text()).toContain("import '../modules/index.js';");
  });
});
