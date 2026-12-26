/**
 * Claude-owned transcript history: the conversation archive, continuation
 * rotation, and the newest-trace lookup. All of it reads the Claude Agent
 * SDK's on-disk `.jsonl` transcripts, so it belongs to this provider and is
 * not part of the runtime contract — ClaudeProvider archives from its
 * PreCompact hook, at the end of each turn (`archiveEachTurn`) and, with the
 * rotation, from `maybeRotateContinuation`; only `newestClaudeTranscript` is
 * declared on the contract (`history.readTrace`).
 *
 * The functions take a clock instead of reading `Date.now()` themselves so
 * tests can pin the archive name and header.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';

import { TIMEZONE, formatLocalStamp } from '../timezone.js';
import type { ProviderEvent } from './types.js';

export interface ClaudeHistoryClock {
  now(): number;
}

export interface ClaudeArchiveInput {
  transcriptPath?: string | null;
  sessionId: string;
  assistantName?: string;
  log(message: string): void;
  /** Log queued messages the archive lacks. Not after a turn's result, when one may still be waiting. */
  checkQueue?: boolean;
}

export interface ClaudeContinuationRotationInput {
  continuation: string;
  assistantName?: string;
  log(message: string): void;
}

interface ClaudeArchivePlan {
  relativePath: string;
  content: string;
}

interface ClaudeContinuationRotationDecision {
  reason?: string;
}

interface ParsedMessage {
  role: 'user' | 'assistant';
  content: string;
}

/** `CLAUDE_CONFIG_DIR` or `~/.claude`: where the SDK keeps settings.json and project transcripts. */
export function claudeConfigDirectory(): string {
  return process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME || os.homedir(), '.claude');
}

/** The newest SDK transcript under `~/.claude/projects`, for `/upload-trace`. */
export function newestClaudeTranscript(): string | null {
  const projects = path.join(os.homedir(), '.claude', 'projects');
  let best: { path: string; mtimeMs: number } | null = null;
  let dirs: string[];
  try {
    dirs = fs.readdirSync(projects);
  } catch {
    return null;
  }
  for (const dir of dirs) {
    let files: string[];
    try {
      files = fs.readdirSync(path.join(projects, dir));
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith('.jsonl')) continue;
      const candidate = path.join(projects, dir, file);
      const mtimeMs = fs.statSync(candidate).mtimeMs;
      if (!best || mtimeMs > best.mtimeMs) best = { path: candidate, mtimeMs };
    }
  }
  return best?.path ?? null;
}

/**
 * Pass a query's events through and archive the session after each turn's
 * result, once the consumer is done with it, so a reply never waits for the
 * archive. A turn that ends without a result is archived as the stream ends.
 */
export async function* archiveEachTurn(
  events: AsyncIterable<ProviderEvent>,
  input: Pick<ClaudeArchiveInput, 'assistantName' | 'log'>,
  fx: ClaudeHistoryClock,
): AsyncGenerator<ProviderEvent> {
  let openTurn: string | undefined;
  const archive = (checkQueue: boolean) => {
    if (!openTurn) return;
    const transcriptPath = findClaudeTranscript(openTurn);
    archiveClaudeTranscript({ ...input, transcriptPath, sessionId: openTurn, checkQueue }, fx);
    openTurn = undefined;
  };
  try {
    for await (const event of events) {
      if (event.type === 'init') openTurn = event.continuation;
      yield event;
      if (event.type === 'result') archive(false);
    }
  } finally {
    archive(true);
  }
}

/** Archive a transcript as markdown into the conversations directory. Never throws. */
export function archiveClaudeTranscript(input: ClaudeArchiveInput, fx: ClaudeHistoryClock): boolean {
  if (!input.transcriptPath || !fs.existsSync(input.transcriptPath)) {
    input.log('No transcript found for archiving');
    return false;
  }

  try {
    const transcriptContent = fs.readFileSync(input.transcriptPath, 'utf-8');
    const indexPath = path.join(path.dirname(input.transcriptPath), 'sessions-index.json');
    let sessionsIndexContent: string | undefined;
    if (fs.existsSync(indexPath)) {
      try {
        sessionsIndexContent = fs.readFileSync(indexPath, 'utf-8');
      } catch {
        // Existing behavior ignores unreadable session indexes.
      }
    }
    const { messages, unarchivedIds } = parseTranscript(transcriptContent);
    if (input.checkQueue && unarchivedIds.length > 0) {
      input.log(`Queued messages not in the archive of ${input.sessionId}: ${unarchivedIds.join(', ')}`);
    }
    const plan = planTranscriptArchive(
      { messages, sessionsIndexContent, sessionId: input.sessionId, assistantName: input.assistantName },
      fx,
    );
    if (!plan) return false;

    const conversationsDir = process.env.NANOCLAW_CONVERSATIONS_DIR || '/workspace/agent/conversations';
    const target = resolveContainedPath(conversationsDir, plan.relativePath, 'Archive planner returned unsafe path');
    fs.mkdirSync(conversationsDir, { recursive: true });
    // Whole or not at all: readers list `*.md`, and the rename is atomic.
    fs.writeFileSync(`${target}.tmp`, plan.content);
    fs.renameSync(`${target}.tmp`, target);
    input.log(`Archived conversation to ${plan.relativePath}`);
    return true;
  } catch (error) {
    input.log(`Failed to archive transcript: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

function planTranscriptArchive(
  input: {
    messages: ParsedMessage[];
    sessionsIndexContent?: string;
    sessionId: string;
    assistantName?: string;
  },
  fx: ClaudeHistoryClock,
): ClaudeArchivePlan | null {
  if (input.messages.length === 0) return null;

  let summary: string | undefined;
  if (input.sessionsIndexContent) {
    try {
      const index = JSON.parse(input.sessionsIndexContent);
      summary = index.entries?.find(
        (entry: { sessionId: string; summary?: string }) => entry.sessionId === input.sessionId,
      )?.summary;
    } catch {
      // Existing behavior ignores malformed session indexes.
    }
  }

  // One file per session and day: each write holds the whole session so far.
  const now = new Date(fx.now());
  return {
    relativePath: `${formatLocalStamp(now, TIMEZONE).slice(0, 10)}-${input.sessionId.slice(0, 8)}.md`,
    content: formatTranscriptMarkdown(input.messages, summary, input.assistantName, now),
  };
}

function promptText(content: string | Array<{ text?: string }>): string {
  return typeof content === 'string' ? content : content.map((part) => part.text || '').join('');
}

/** The ids of the chat messages (`formatSingleChat`) in a prompt. */
function messageIds(prompt: string): string[] {
  return [...prompt.matchAll(/^<message id="(\d+)"/gm)].map((match) => match[1]);
}

/** The messages to archive, and the ids the CLI's queue took in that none of them holds. */
function parseTranscript(content: string): { messages: ParsedMessage[]; unarchivedIds: string[] } {
  const messages: ParsedMessage[] = [];
  const queuedIds = new Set<string>();
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.type === 'user' && entry.message?.content) {
        // A compaction summary retells what the archive already holds.
        if (entry.isCompactSummary) continue;
        const text = promptText(entry.message.content);
        if (text) messages.push({ role: 'user', content: text });
      } else if (entry.attachment?.commandMode === 'prompt') {
        // A `queued_command` attachment: a message that arrived mid-turn.
        messages.push({ role: 'user', content: promptText(entry.attachment.prompt) });
      } else if (entry.operation === 'enqueue') {
        for (const id of messageIds(entry.content)) queuedIds.add(id);
      } else if (entry.type === 'assistant' && entry.message?.content) {
        const text = entry.message.content
          .filter((part: { type: string }) => part.type === 'text')
          .map((part: { text: string }) => part.text)
          .join('');
        if (text) messages.push({ role: 'assistant', content: text });
      }
    } catch {
      // Existing behavior skips malformed transcript lines.
    }
  }
  for (const message of messages) {
    for (const id of messageIds(message.content)) queuedIds.delete(id);
  }
  return { messages, unarchivedIds: [...queuedIds] };
}

function formatTranscriptMarkdown(
  messages: ParsedMessage[],
  title: string | undefined,
  assistantName: string | undefined,
  now: Date,
): string {
  const date = now.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
  const lines = [`# ${title || 'Conversation'}`, '', `Archived: ${date}`, '', '---', ''];
  for (const message of messages) {
    const sender = message.role === 'user' ? 'User' : assistantName || 'Assistant';
    const cut = message.role === 'assistant' && message.content.length > 2000;
    const content = cut ? `${message.content.slice(0, 2000)}...` : message.content;
    lines.push(`**${sender}**: ${content}`, '');
  }
  return lines.join('\n');
}

/**
 * Before resuming, archive the session, so a turn the last runner never
 * finished is in the archive too. Then drop a transcript that is gone or has
 * grown too large or too old to cold-resume within the host's idle ceiling:
 * move the `.jsonl` aside and return the reason; null keeps resuming.
 */
export function rotateClaudeContinuation(
  input: ClaudeContinuationRotationInput,
  fx: ClaudeHistoryClock,
): string | null {
  const transcriptPath = findClaudeTranscript(input.continuation);
  // A failed lookup proves nothing, so keep resuming.
  if (transcriptPath === undefined) return null;
  // Claude Code deletes old transcripts (cleanupPeriodDays, 30 by default).
  // Resuming one fails the turn with "No conversation found", so start fresh.
  if (transcriptPath === null) return 'transcript not found';

  archiveClaudeTranscript(
    {
      transcriptPath,
      sessionId: input.continuation,
      assistantName: input.assistantName,
      log: input.log,
      checkQueue: true,
    },
    fx,
  );

  try {
    const size = fs.statSync(transcriptPath).size;
    let firstDatedLine = '';
    try {
      firstDatedLine = readFirstDatedLine(transcriptPath);
    } catch {
      // Size-only rotation must survive an unreadable first entry.
    }
    const decision = decideContinuationRotation({ size, firstDatedLine }, fx);
    if (!decision?.reason) return null;

    try {
      fs.renameSync(transcriptPath, `${transcriptPath}.rotated-${fx.now()}`);
    } catch (error) {
      input.log(`Failed to move rotated transcript aside: ${error instanceof Error ? error.message : String(error)}`);
    }
    return decision.reason;
  } catch {
    return null;
  }
}

function decideContinuationRotation(
  input: { size: number; firstDatedLine: string },
  fx: ClaudeHistoryClock,
): ClaudeContinuationRotationDecision | null {
  const maxBytes = Number(process.env.CLAUDE_TRANSCRIPT_ROTATE_BYTES) || 12 * 1024 * 1024;
  const rawDays = process.env.CLAUDE_TRANSCRIPT_ROTATE_AGE_DAYS;
  const days = rawDays === undefined || rawDays.trim() === '' ? 14 : Number(rawDays);
  const maxAgeMs = !Number.isFinite(days) ? 14 * 86_400_000 : days > 0 ? days * 86_400_000 : Infinity;
  let startMs: number | null = null;
  try {
    const timestamp = JSON.parse(input.firstDatedLine)?.timestamp;
    const parsed = timestamp ? Date.parse(timestamp) : NaN;
    if (!Number.isNaN(parsed)) startMs = parsed;
  } catch {
    // Existing behavior ignores unreadable first entries.
  }

  const ageMs = startMs === null ? 0 : fx.now() - startMs;
  if (input.size > maxBytes) {
    return {
      reason: `transcript ${(input.size / 1_048_576).toFixed(1)}MB > ${(maxBytes / 1_048_576).toFixed(0)}MB cap`,
    };
  }
  if (startMs !== null && ageMs > maxAgeMs) {
    return {
      reason: `transcript ${(ageMs / 86_400_000).toFixed(1)}d old > ${(maxAgeMs / 86_400_000).toFixed(0)}d cap`,
    };
  }
  return null;
}

function findClaudeTranscript(sessionId: string): string | null | undefined {
  return findContinuationFile(path.join(claudeConfigDirectory(), 'projects'), `${sessionId}.jsonl`);
}

/** The transcript's path, null when it does not exist, undefined when the lookup itself failed. */
function findContinuationFile(root: string, fileName: string): string | null | undefined {
  let directories: string[];
  try {
    directories = fs.readdirSync(root);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined;
  }
  for (const directory of directories) {
    const candidate = path.join(root, directory, fileName);
    try {
      fs.statSync(candidate);
      return candidate;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return undefined;
    }
  }
  return null;
}

// A transcript's age is its first entry that carries a timestamp, not its first line: Claude Code
// 2.1.321 opens a transcript with a session-owner record that has none.
function readFirstDatedLine(filePath: string): string {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
    for (const line of buffer.toString('utf-8', 0, bytes).split('\n')) {
      try {
        if (typeof JSON.parse(line)?.timestamp === 'string') return line;
      } catch {
        // A line cut off by the read window, or one that is not JSON, dates nothing.
      }
    }
    return '';
  } finally {
    fs.closeSync(fd);
  }
}

function resolveContainedPath(root: string, relativePath: string, errorPrefix: string): string {
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, relativePath);
  const relative = path.relative(resolvedRoot, target);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`${errorPrefix} '${relativePath}'`);
  }
  return target;
}
