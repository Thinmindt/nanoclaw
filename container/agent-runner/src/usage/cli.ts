#!/usr/bin/env bun
/**
 * token-usage: the raw token counts of this seat's current Claude session,
 * the main thread and its subagents apart. Raw counts only: no weighting, no
 * pricing, nothing about plan limits. Named so it does not collide with the
 * native `/usage`, `/cost` or `/stats`.
 *
 * Run in the seat by the token-usage skill:
 *   bun /app/src/usage/cli.ts [--session]
 *
 * The session is the mailbox's `continuation:claude` row, else
 * CLAUDE_CODE_SESSION_ID. Its transcript is `<config>/projects/<project>/<session>.jsonl`;
 * its subagents are every `.jsonl` under `<session>/subagents/`, workflow
 * agents' nested folders included. A rotated
 * `<session>.jsonl.rotated-<ms>` is an earlier session and is not read.
 */
import fs from 'fs';
import path from 'path';

import '../modules/index.js';
import { getContinuation } from '../db/session-state.js';
import { getAgentMailbox, readMailboxContext } from '../mailbox/index.js';
import { claudeConfigDirectory } from '../providers/claude-history.js';
import { TIMEZONE, formatLocalStamp } from '../timezone.js';
import { parseTranscript, sumCalls, type TokenCounts, type TranscriptCounts } from './parse.js';

export interface TokenUsageInput {
  args: string[];
  /** The Claude config folder, holding `projects/`. */
  configDir: string;
  /** The mailbox's `continuation:claude` value, if any. */
  continuation(): Promise<string | undefined>;
  envSessionId: string | undefined;
  /** The zone the seat's other times are in; the span is shown in it. */
  timezone: string;
}

export interface TokenUsageResult {
  /** 0 with the report for stdout; nonzero with one line for stderr. */
  code: number;
  text: string;
}

export async function tokenUsage(input: TokenUsageInput): Promise<TokenUsageResult> {
  if (input.args.some((arg) => arg !== '--session')) {
    return { code: 1, text: 'token-usage: usage: bun /app/src/usage/cli.ts [--session]' };
  }
  const projects = path.join(input.configDir, 'projects');
  if (!fs.existsSync(projects)) {
    return { code: 1, text: `token-usage: no Claude projects folder at ${projects}; this command is for Claude seats` };
  }
  let continuation: string | undefined;
  try {
    continuation = await input.continuation();
  } catch (error) {
    return { code: 1, text: `token-usage: cannot read the mailbox: ${String(error)}` };
  }
  const sessionId = continuation ?? input.envSessionId;
  if (!sessionId) {
    return {
      code: 1,
      text: 'token-usage: no current session: no continuation:claude row in the mailbox and CLAUDE_CODE_SESSION_ID is not set',
    };
  }
  // The rule rotation uses too: findContinuationFile in providers/claude-history.ts.
  const transcript = fs
    .readdirSync(projects)
    .map((project) => path.join(projects, project, `${sessionId}.jsonl`))
    .find((candidate) => fs.existsSync(candidate));
  if (!transcript) {
    return { code: 1, text: `token-usage: no transcript for session ${sessionId} under ${projects}` };
  }

  const subagentDir = path.join(path.dirname(transcript), sessionId, 'subagents');
  const subagentFiles = fs.existsSync(subagentDir)
    ? fs
        .readdirSync(subagentDir, { recursive: true, encoding: 'utf-8' })
        .filter((file) => file.endsWith('.jsonl'))
        .map((file) => path.join(subagentDir, file))
    : [];
  const read = (file: string): TranscriptCounts => parseTranscript(fs.readFileSync(file, 'utf-8'));
  return { code: 0, text: formatSession(sessionId, read(transcript), subagentFiles.map(read), input.timezone) };
}

/** The report: ids, timestamps and counts only, never text from the transcript. */
export function formatSession(
  sessionId: string,
  main: TranscriptCounts,
  subagents: TranscriptCounts[],
  timezone: string,
): string {
  const subagentCalls = subagents.flatMap((transcript) => transcript.calls);
  // A session runs until its transcript rotates or is cleared, often for days:
  // the span says what the totals cover, in local time like every other time the seat sees.
  const local = (timestamp: string): string => formatLocalStamp(new Date(timestamp), timezone);
  const span =
    main.calls.length > 0
      ? `calls from ${local(main.calls[0].timestamp)} to ${local(main.calls[main.calls.length - 1].timestamp)} (${timezone})`
      : 'no calls yet';
  const lines = [
    `Session ${sessionId}, ${span}: raw token counts (no weighting, no pricing)`,
    `Main thread: calls ${main.calls.length}; ${formatCounts(sumCalls(main.calls))}`,
    `Subagents (${subagents.length} transcripts): calls ${subagentCalls.length}; ${formatCounts(sumCalls(subagentCalls))}`,
  ];
  const all = [main, ...subagents];
  const total = (key: 'unparsableLines' | 'entriesWithoutIdOrUsage' | 'usageMissingBucket'): number =>
    all.reduce((sum, transcript) => sum + transcript[key], 0);
  const unparsable = total('unparsableLines');
  const withoutIdOrUsage = total('entriesWithoutIdOrUsage');
  const missingBucket = total('usageMissingBucket');
  if (unparsable + withoutIdOrUsage + missingBucket > 0) {
    lines.push(
      `Warning: unparsable lines ${unparsable}, assistant entries without a message id or usage ${withoutIdOrUsage}, ` +
        `usage objects missing a bucket ${missingBucket}; the counts above may be short`,
    );
  }
  return lines.join('\n');
}

function formatCounts(counts: TokenCounts): string {
  const n = (value: number): string => value.toLocaleString('en-US');
  return `input ${n(counts.input)}, output ${n(counts.output)}, cache write ${n(counts.cacheWrite)}, cache read ${n(counts.cacheRead)}`;
}

/** The `continuation:claude` row, read through the mailbox the way `ncl` opens it. */
export async function mailboxContinuation(): Promise<string | undefined> {
  const mailbox = getAgentMailbox();
  await mailbox.start(await readMailboxContext());
  try {
    return await mailbox.run(() => getContinuation('claude'));
  } finally {
    await mailbox.stop();
  }
}

if (import.meta.main) {
  const result = await tokenUsage({
    args: process.argv.slice(2),
    configDir: claudeConfigDirectory(),
    continuation: mailboxContinuation,
    envSessionId: process.env.CLAUDE_CODE_SESSION_ID,
    timezone: TIMEZONE,
  });
  (result.code === 0 ? process.stdout : process.stderr).write(`${result.text}\n`);
  process.exitCode = result.code;
}
