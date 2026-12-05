import { describe, expect, it } from 'bun:test';
import fs from 'fs';
import path from 'path';

import { parseTranscript } from './parse.js';

// Fixtures in the transcript shape this parser was written against (Claude Code 2.1,
// read 2026-12-05 from a seat's `.claude-shared/projects`): a message written as
// several entries, a `<synthetic>` entry, a compact boundary and summary, and a last
// line still being written. They pin that shape; a later format change does not fail
// them. At run time it shows in the parser's three counts, or, where an assistant
// entry is no longer typed `assistant`, only as fewer calls.
const projects = path.join(import.meta.dir, 'fixtures', 'projects');
const fixture = (name: string): string => fs.readFileSync(path.join(projects, name), 'utf-8');

describe('parseTranscript', () => {
  it('returns one record per message id, last entry winning, without synthetic entries or the half-written last line', () => {
    const parsed = parseTranscript(fixture('-workspace-extra-workbench/5e55a0d0-0000-4000-8000-000000000001.jsonl'));

    expect(parsed).toEqual({
      calls: [
        {
          id: 'msg_01A',
          timestamp: '2026-12-05T08:00:03.000Z',
          input: 4,
          output: 120,
          cacheWrite: 2000,
          cacheRead: 10000,
        },
        {
          id: 'msg_01B',
          timestamp: '2026-12-05T08:00:06.000Z',
          input: 1,
          output: 30,
          cacheWrite: 500,
          cacheRead: 12000,
        },
        {
          id: 'msg_01C',
          timestamp: '2026-12-05T09:05:02.000Z',
          input: 2,
          output: 45,
          cacheWrite: 300,
          cacheRead: 12500,
        },
      ],
      unparsableLines: 0,
      entriesWithoutIdOrUsage: 0,
      usageMissingBucket: 0,
    });
  });

  it('counts unparsable lines, assistant entries without a message id or usage, and usage missing a bucket', () => {
    const parsed = parseTranscript(fixture('-workspace-agent/5e55a0d0-0000-4000-8000-000000000002.jsonl'));

    expect(parsed).toEqual({
      calls: [
        {
          id: 'msg_04A',
          timestamp: '2026-12-05T10:00:00.000Z',
          input: 1,
          output: 10,
          cacheWrite: 100,
          cacheRead: 1000,
        },
        {
          id: 'msg_04D',
          timestamp: '2026-12-05T10:00:03.000Z',
          input: 2,
          output: 20,
          cacheWrite: 0,
          cacheRead: 2000,
        },
      ],
      unparsableLines: 1,
      entriesWithoutIdOrUsage: 4,
      usageMissingBucket: 1,
    });
  });
});
