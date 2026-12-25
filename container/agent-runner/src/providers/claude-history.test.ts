import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import { TIMEZONE, formatLocalStamp } from '../timezone.js';
import { archiveClaudeTranscript, type ClaudeHistoryClock } from './claude-history.js';

// The archive is Claude-internal: the PreCompact hook, each turn's end and the
// start-up check call it with the real clock. These pin what a reader can
// observe — the archive name, its local date, what it holds, and the log
// lines — under a fixed clock.

const REAL_CLOCK: ClaudeHistoryClock = { now: () => Date.now() };

function fixedClock(ms: number): ClaudeHistoryClock {
  return { now: () => ms };
}

describe('archiveClaudeTranscript', () => {
  it('archives a transcript into the conversations directory', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `runtime-transcript-${process.pid}-`));
    const transcriptPath = path.join(root, 'transcript.jsonl');
    const conversationsDir = path.join(root, 'conversations');
    const previous = process.env.NANOCLAW_CONVERSATIONS_DIR;
    process.env.NANOCLAW_CONVERSATIONS_DIR = conversationsDir;
    fs.writeFileSync(transcriptPath, '{"type":"user","message":{"content":"hello"}}\n');

    try {
      const clockMs = Date.parse('2027-02-03T23:59:59.900Z');
      const clockDate = new Date(clockMs);
      const logs: string[] = [];
      expect(
        archiveClaudeTranscript(
          { transcriptPath, sessionId: '0a1b2c3d-session', assistantName: 'Claude', log: (line) => logs.push(line) },
          fixedClock(clockMs),
        ),
      ).toBe(true);
      const [archive] = fs.readdirSync(conversationsDir);
      expect(archive).toBe(`${formatLocalStamp(clockDate, TIMEZONE).slice(0, 10)}-0a1b2c3d.md`);
      expect(fs.readFileSync(path.join(conversationsDir, archive), 'utf-8')).toContain('**User**: hello');
      expect(logs[0]).toContain('Archived conversation to');
    } finally {
      if (previous === undefined) delete process.env.NANOCLAW_CONVERSATIONS_DIR;
      else process.env.NANOCLAW_CONVERSATIONS_DIR = previous;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps empty transcripts a no-op before reading the optional sessions index', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `runtime-transcript-noop-${process.pid}-`));
    const transcriptPath = path.join(root, 'empty.jsonl');
    const conversationsDir = path.join(root, 'conversations');
    const previous = process.env.NANOCLAW_CONVERSATIONS_DIR;
    process.env.NANOCLAW_CONVERSATIONS_DIR = conversationsDir;
    fs.writeFileSync(transcriptPath, '');

    try {
      fs.mkdirSync(path.join(root, 'sessions-index.json'));
      const logs: string[] = [];
      expect(
        archiveClaudeTranscript({ transcriptPath, sessionId: 'empty', log: (line) => logs.push(line) }, REAL_CLOCK),
      ).toBe(false);
      expect(logs).toEqual([]);
      expect(fs.existsSync(conversationsDir)).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.NANOCLAW_CONVERSATIONS_DIR;
      else process.env.NANOCLAW_CONVERSATIONS_DIR = previous;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports a failed archive write instead of throwing', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `runtime-transcript-blocked-${process.pid}-`));
    const transcriptPath = path.join(root, 'transcript.jsonl');
    const conversationsDir = path.join(root, 'not-a-directory');
    const previous = process.env.NANOCLAW_CONVERSATIONS_DIR;
    process.env.NANOCLAW_CONVERSATIONS_DIR = conversationsDir;
    fs.writeFileSync(transcriptPath, '{"type":"user","message":{"content":"hello"}}\n');
    fs.writeFileSync(conversationsDir, 'blocked');

    try {
      const logs: string[] = [];
      expect(
        archiveClaudeTranscript({ transcriptPath, sessionId: 'session', log: (line) => logs.push(line) }, REAL_CLOCK),
      ).toBe(false);
      expect(logs[0]).toContain('Failed to archive transcript:');
    } finally {
      if (previous === undefined) delete process.env.NANOCLAW_CONVERSATIONS_DIR;
      else process.env.NANOCLAW_CONVERSATIONS_DIR = previous;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('what the archive holds', () => {
  const DAY = Date.parse('2027-02-03T20:00:00Z');
  let root: string;
  let conversationsDir: string;
  let previous: string | undefined;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), `runtime-archive-${process.pid}-`));
    conversationsDir = path.join(root, 'conversations');
    previous = process.env.NANOCLAW_CONVERSATIONS_DIR;
    process.env.NANOCLAW_CONVERSATIONS_DIR = conversationsDir;
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.NANOCLAW_CONVERSATIONS_DIR;
    else process.env.NANOCLAW_CONVERSATIONS_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });

  function archive(entries: object[], sessionId = 'aaaaaaaa-1', now = DAY): { ok: boolean; logs: string[] } {
    const transcriptPath = path.join(root, `${sessionId}.jsonl`);
    fs.writeFileSync(transcriptPath, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
    const logs: string[] = [];
    const ok = archiveClaudeTranscript({ transcriptPath, sessionId, log: (line) => logs.push(line) }, fixedClock(now));
    return { ok, logs };
  }

  const files = () => fs.readdirSync(conversationsDir).sort();
  /** The archive's entries, without its header. */
  const body = (file = files()[0]) =>
    fs.readFileSync(path.join(conversationsDir, file), 'utf-8').split('---\n\n')[1].trimEnd().split('\n\n');

  const user = (content: string, extra = {}) => ({ type: 'user', message: { role: 'user', content }, ...extra });
  const assistant = (text: string) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
  const queued = (prompt: string, commandMode = 'prompt') => ({
    type: 'attachment',
    attachment: { type: 'queued_command', prompt, commandMode },
  });
  const queueLine = (operation: string, content: string) => ({ type: 'queue-operation', operation, content });

  it('holds a mid-turn message once per entry, in order, and nothing else the queue wrote', () => {
    const late = '<message id="2" sender="A">late</message>';
    archive([
      user('start'),
      assistant('working'),
      queueLine('enqueue', late),
      queued(late),
      queueLine('remove', late),
      queued('a helper finished', 'task-notification'),
      assistant('answered'),
      user(late),
    ]);
    expect(body()).toEqual([
      '**User**: start',
      '**Assistant**: working',
      `**User**: ${late}`,
      '**Assistant**: answered',
      `**User**: ${late}`,
    ]);
  });

  it('holds a long batch whole, leaves out compaction summaries and still cuts assistant text', () => {
    const batch = [1, 2, 3].map((id) => `<message id="${id}" sender="A">${'x'.repeat(1500)}</message>`).join('\n');
    archive([user('a summary', { isCompactSummary: true }), user(batch), assistant('y'.repeat(2001))]);
    expect(body()).toEqual([`**User**: ${batch}`, `**Assistant**: ${'y'.repeat(2000)}...`]);
  });

  it('keeps one file per session and day, holding the latest write', () => {
    archive([user('one')], 'aaaaaaaa-1');
    archive([user('other')], 'bbbbbbbb-1');
    archive([user('one'), user('two')], 'aaaaaaaa-1');
    archive([user('next day')], 'aaaaaaaa-1', DAY + 86_400_000);
    const day = (ms: number) => formatLocalStamp(new Date(ms), TIMEZONE).slice(0, 10);
    expect(files().map((file) => [file, body(file)])).toEqual([
      [`${day(DAY)}-aaaaaaaa.md`, ['**User**: one', '**User**: two']],
      [`${day(DAY)}-bbbbbbbb.md`, ['**User**: other']],
      [`${day(DAY + 86_400_000)}-aaaaaaaa.md`, ['**User**: next day']],
    ]);
  });

  it('leaves the last whole archive in place when a write is cut short', () => {
    archive([user('whole')]);
    const transcriptPath = path.join(root, 'cut.jsonl');
    fs.writeFileSync(transcriptPath, `${JSON.stringify(user('never whole'))}\n`);
    const realWrite = fs.writeFileSync;
    const cut = spyOn(fs, 'writeFileSync').mockImplementation((file) => {
      realWrite(file, 'half');
      throw new Error('disk full');
    });
    const logs: string[] = [];
    try {
      archiveClaudeTranscript(
        { transcriptPath, sessionId: 'aaaaaaaa-1', log: (line) => logs.push(line) },
        fixedClock(DAY),
      );
    } finally {
      cut.mockRestore();
    }
    expect(logs).toEqual(['Failed to archive transcript: disk full']);
    const archives = files().filter((file) => file.endsWith('.md'));
    expect(archives.map((file) => body(file))).toEqual([['**User**: whole']]);
  });
});
