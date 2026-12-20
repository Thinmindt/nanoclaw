/**
 * The workbench's own words, read by the board: the item states, and an item
 * file's state and title. Plain values in, plain values out; the reading of
 * files and the HTTP layer live in workbench.ts and server.ts.
 */
import { parse } from 'yaml';

export const STATES = [
  'Gap',
  'Proposed',
  'Refining',
  'Agreed',
  'ToDo',
  'In progress',
  'In review',
  'Done',
  'Shelved',
] as const;
export type State = (typeof STATES)[number];

export function isState(value: unknown): value is State {
  return (STATES as readonly unknown[]).includes(value);
}

/**
 * An item file's state and title: frontmatter between the leading `---`
 * lines, and the first `# ` line as the title (the id when there is none).
 */
export function readItem(text: string, id: string): { state: State; title: string } | { fault: string } {
  const lines = text.split(/\r?\n/);
  const closing = lines[0] === '---' ? lines.indexOf('---', 1) : -1;
  if (closing === -1) return { fault: 'it has no frontmatter' };
  let data: unknown;
  try {
    data = parse(lines.slice(1, closing).join('\n'));
  } catch {
    return { fault: 'its frontmatter is not valid YAML' };
  }
  const state = (data as { state?: unknown } | null)?.state;
  if (!isState(state)) return { fault: 'its state is not one of the workbench states' };
  const heading = lines.slice(closing + 1).find((line) => line.startsWith('# '));
  return { state, title: heading?.slice(2).trim() ?? id };
}

/** Every value on a page passes through here: titles and fields are written by seats. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
