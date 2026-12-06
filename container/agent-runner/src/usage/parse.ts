/**
 * Raw token counts from a Claude Code transcript (`<session>.jsonl`). Pure:
 * transcript text in, one record per model call out.
 *
 * Claude Code writes one model call as several assistant entries, one per
 * content block, each carrying the call's usage; the last entry written is the
 * final count, so calls are keyed by `message.id` and the last entry wins.
 * Entries whose model is `<synthetic>` are the runtime's own, not model calls.
 *
 * The transcript format is Claude Code's, not ours. The fixtures beside the
 * tests pin the shape this parser was written against; a later change to it
 * does not fail them. Some changes show at run time in the three counts below.
 * Others change the numbers with no warning: an assistant entry no longer typed
 * `assistant` drops out (fewer calls), and a renamed `<synthetic>` marker lets
 * the runtime's own entries in (more calls). Reasoned from this code, not tested.
 */

export interface TokenCounts {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

export interface CallRecord extends TokenCounts {
  id: string;
  /** The timestamp of the call's last entry. */
  timestamp: string;
}

export interface TranscriptCounts {
  calls: CallRecord[];
  /** Complete lines that are not JSON; a last line still being written is not read. */
  unparsableLines: number;
  /** Assistant entries with no `message.id` or no usage: not counted as calls. */
  entriesWithoutIdOrUsage: number;
  /** Usage objects lacking one of the four buckets; the bucket counts as 0. */
  usageMissingBucket: number;
}

const BUCKETS: Record<keyof TokenCounts, string> = {
  input: 'input_tokens',
  output: 'output_tokens',
  cacheWrite: 'cache_creation_input_tokens',
  cacheRead: 'cache_read_input_tokens',
};

/** What a parsed line may hold; nothing in it is checked until read. */
type TranscriptEntry = {
  type?: unknown;
  timestamp?: unknown;
  message?: { id?: unknown; model?: unknown; usage?: Record<string, unknown> };
} | null;

export function parseTranscript(text: string): TranscriptCounts {
  const lines = text.split('\n');
  // Every complete line ends in a newline, so the piece after the last one is
  // empty, or the line the live session is writing right now: not read.
  lines.pop();
  const calls = new Map<string, CallRecord>();
  const counts = { unparsableLines: 0, entriesWithoutIdOrUsage: 0, usageMissingBucket: 0 };

  for (const line of lines) {
    let entry: TranscriptEntry;
    try {
      entry = JSON.parse(line);
    } catch {
      counts.unparsableLines++;
      continue;
    }
    if (entry?.type !== 'assistant' || entry.message?.model === '<synthetic>') continue;
    const id = entry.message?.id;
    const usage = entry.message?.usage;
    if (typeof id !== 'string' || !usage) {
      counts.entriesWithoutIdOrUsage++;
      continue;
    }
    let missing = false;
    const bucket = (key: keyof TokenCounts): number => {
      const value = usage[BUCKETS[key]];
      if (typeof value === 'number') return value;
      missing = true;
      return 0;
    };
    calls.set(id, {
      id,
      timestamp: String(entry.timestamp),
      input: bucket('input'),
      output: bucket('output'),
      cacheWrite: bucket('cacheWrite'),
      cacheRead: bucket('cacheRead'),
    });
    if (missing) counts.usageMissingBucket++;
  }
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
