/**
 * Raw token counts from a Claude Code transcript (`<session>.jsonl`). Pure:
 * transcript text in, one record per model call out.
 *
 * Claude Code writes one model call as several assistant entries, one per
 * content block, each carrying the call's usage; the last entry written is the
 * final count, so calls are keyed by `message.id` and the last entry wins.
 * Entries whose model is `<synthetic>` are the runtime's own, not model calls.
 *
 * The transcript format is Claude Code's, not ours: the fixtures beside the
 * tests pin today's shape, and the three counts below report entries this
 * parser could not read, so a format change shows instead of a wrong total.
 */

export interface TokenCounts {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

export interface CallRecord extends TokenCounts {
  id: string;
}

export interface TranscriptCounts {
  calls: CallRecord[];
  /** Lines that are not JSON, apart from a last line still being written. */
  unparsableLines: number;
  entriesWithoutUsage: number;
  /** Usage objects lacking one of the four buckets; the bucket counts as 0. */
  usageMissingBucket: number;
}

const BUCKETS: Record<keyof TokenCounts, string> = {
  input: 'input_tokens',
  output: 'output_tokens',
  cacheWrite: 'cache_creation_input_tokens',
  cacheRead: 'cache_read_input_tokens',
};

interface TranscriptEntry {
  type?: string;
  message: { id: string; model?: string; usage?: Record<string, unknown> };
}

export function parseTranscript(text: string): TranscriptCounts {
  const lines = text.split('\n');
  // Every complete line ends in a newline, so the piece after the last one is
  // empty, or the line the live session is writing right now.
  const tail = lines.pop()!;
  const calls = new Map<string, CallRecord>();
  const counts = { unparsableLines: 0, entriesWithoutUsage: 0, usageMissingBucket: 0 };

  const read = (line: string, complete: boolean): void => {
    let entry: TranscriptEntry;
    try {
      entry = JSON.parse(line);
    } catch {
      if (complete) counts.unparsableLines++;
      return;
    }
    if (entry.type !== 'assistant' || entry.message.model === '<synthetic>') return;
    const usage = entry.message.usage;
    if (!usage) {
      counts.entriesWithoutUsage++;
      return;
    }
    let missing = false;
    const bucket = (key: keyof TokenCounts): number => {
      const value = usage[BUCKETS[key]];
      if (typeof value === 'number') return value;
      missing = true;
      return 0;
    };
    calls.set(entry.message.id, {
      id: entry.message.id,
      input: bucket('input'),
      output: bucket('output'),
      cacheWrite: bucket('cacheWrite'),
      cacheRead: bucket('cacheRead'),
    });
    if (missing) counts.usageMissingBucket++;
  };

  for (const line of lines) read(line, true);
  if (tail) read(tail, false);
  return { calls: [...calls.values()], ...counts };
}

export function sumCalls(calls: TokenCounts[]): TokenCounts {
  const total = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };
  for (const call of calls) {
    total.input += call.input;
    total.output += call.output;
    total.cacheWrite += call.cacheWrite;
    total.cacheRead += call.cacheRead;
  }
  return total;
}
