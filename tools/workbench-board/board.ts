/**
 * The board's decisions: parse an item file, place every item by one grid of
 * kind by state, and render the page. Plain values in, plain values out; the
 * reading of files and the HTTP layer live in workbench.ts and server.ts.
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
type State = (typeof STATES)[number];

export const COLUMNS = ['ideas', 'owner', 'building', 'review', 'hands', 'done'] as const;
export type ColumnId = (typeof COLUMNS)[number];

/** What one cell of the grid does with the items it holds. */
export type Cell = { column: ColumnId; queued?: true } | 'hidden' | 'label' | 'strip';
type Row = Partial<Record<State, Cell>>;

export interface Grid {
  /** No kind, with children: the item is a parent, shown only as a label on its children's cards. */
  parent: Row;
  /** No kind, no children. */
  lone: Row;
  /** Keyed by the `kind` field; a kind not listed here goes to the strip. */
  kinds: Record<string, Row>;
}

/** One row of the grid. Proposed, Refining and Agreed share a cell. */
function row(gap: Cell, early: Cell, todo: Cell, inProgress: Cell, inReview: Cell, done: Cell, shelved: Cell): Row {
  return {
    Gap: gap,
    Proposed: early,
    Refining: early,
    Agreed: early,
    ToDo: todo,
    'In progress': inProgress,
    'In review': inReview,
    Done: done,
    Shelved: shelved,
  };
}

const ideas: Cell = { column: 'ideas' };
const owner: Cell = { column: 'owner' };
const building: Cell = { column: 'building' };
const review: Cell = { column: 'review' };
const hands: Cell = { column: 'hands' };
const done: Cell = { column: 'done' };

/** The allow list: an item is shown only where its row and state name a column. */
export const GRID: Grid = {
  parent: row('label', 'label', 'label', 'label', 'label', 'hidden', 'hidden'),
  lone: row(ideas, 'strip', 'strip', 'strip', 'strip', done, 'hidden'),
  kinds: {
    spec: row('strip', owner, owner, owner, owner, done, 'hidden'),
    info: row('strip', owner, owner, owner, owner, done, 'hidden'),
    build: row('strip', ideas, { column: 'building', queued: true }, building, review, done, 'hidden'),
    'owner-step': row('strip', hands, hands, hands, hands, done, 'hidden'),
  },
};

/** Done shows items done today or in this many days before. */
export const DONE_WINDOW_DAYS = 14;

/** The frontmatter fields the board reads; each must be a plain string when present. */
const FIELDS = ['state', 'kind', 'owner', 'parent', 'priority', 'size', 'updated', 'done'] as const;
type Fields = Partial<Record<(typeof FIELDS)[number], string>>;

export interface ItemFile {
  /**
   * The file's name in its project's items folder, as listed. An entry with a
   * fault may name a folder instead, always with a `/` in it. No item file
   * name holds a `/`, so a folder's entry never shadows a listed item.
   */
  name: string;
  text: string;
  /** Why the reader could not read it, if it could not. */
  fault?: string;
}

interface Item {
  name: string;
  /** The listed file name without `.md`: what a child's `parent` must match. */
  stem: string;
  title: string;
  fields: Fields;
  /** Why the file cannot be read as an item, if it cannot. */
  fault?: string;
}

/** Frontmatter between the leading `---` lines, and the first `# ` line as the title. */
function parseItem(file: ItemFile): Item {
  const stem = file.name.replace(/\.md$/, '');
  const lines = file.text.split(/\r?\n/);
  const closing = lines[0] === '---' ? lines.indexOf('---', 1) : -1;
  const heading = lines.slice(closing + 1).find((line) => line.startsWith('# '));
  const item: Item = { name: file.name, stem, title: heading?.slice(2).trim() ?? stem, fields: {} };
  if (file.fault) return { ...item, fault: file.fault };
  if (closing === -1) return { ...item, fault: 'no frontmatter' };
  let data: unknown;
  try {
    data = parse(lines.slice(1, closing).join('\n'));
  } catch {
    return { ...item, fault: 'frontmatter is not valid YAML' };
  }
  if (typeof data !== 'object' || data === null) return { ...item, fault: 'frontmatter is not a mapping' };
  for (const field of FIELDS) {
    const value: unknown = Reflect.get(data, field);
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') return { ...item, fault: `${field} is not a plain string` };
    item.fields[field] = value;
  }
  return item;
}

export interface Card {
  name: string;
  stem: string;
  title: string;
  owner?: string;
  priority: string;
  size: string;
  queued: boolean;
  /** The parent's title and progress, on a child's card. */
  label?: { title: string; done: number; total: number };
}

export interface Board {
  columns: Record<ColumnId, Card[]>;
  /** "Doesn't fit": every item the grid does not place and every entry the reader could not read, with the reason. */
  strip: { name: string; reason: string }[];
  /** Parents, which have no card of their own. */
  labels: string[];
  hidden: string[];
  /** Done items older than the window: counted, not shown. */
  donePast: string[];
}

/** The reason an item goes to the strip before the grid is consulted, if any. */
function misfit(item: Item, children: Item[], parent: Item | undefined): string | undefined {
  // A missing state is caught with the unknown ones, in place().
  const { kind, priority, size } = item.fields;
  if (item.fault) return item.fault;
  if (priority === undefined) return 'missing priority';
  if (size === undefined) return 'missing size';
  if (item.fields.parent !== undefined && !parent) return 'parent matches no listed item';
  // A parent with a fault has unread fields, so whether it has a parent of its own is unknown.
  if (parent?.fault) return "its parent doesn't fit";
  if (parent?.fields.parent !== undefined) return 'its parent has a parent';
  if (kind !== undefined && children.length > 0) return 'has a kind and children';
  return undefined;
}

/** The grid's cell for an item, or why it goes to the strip. */
function place(
  item: Item,
  children: Item[],
  parent: Item | undefined,
  grid: Grid,
): Exclude<Cell, 'strip'> | { reason: string } {
  const reason = misfit(item, children, parent);
  if (reason) return { reason };
  const { state = '', kind } = item.fields;
  const cells: Row | undefined =
    kind === undefined ? (children.length > 0 ? grid.parent : grid.lone) : grid.kinds[kind];
  if (cells === undefined) return { reason: 'unknown kind' };
  if (!(STATES as readonly string[]).includes(state)) return { reason: 'unknown state' };
  const cell = cells[state as State];
  if (cell === undefined || cell === 'strip') return { reason: `no column for ${kind ?? 'no kind'} in ${state}` };
  return cell;
}

/** Calendar days in UTC: today and the DONE_WINDOW_DAYS before it. A date that does not parse is outside. */
function withinDoneWindow(date: string | undefined, today: Date): boolean {
  const start = Date.parse(today.toISOString().slice(0, 10)) - DONE_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  return Date.parse(date ?? '') >= start;
}

/** Place every item file. Each file lands in exactly one of the board's lists. */
export function placeItems(files: ItemFile[], today: Date, grid: Grid = GRID): Board {
  const items = files.map(parseItem);
  const byStem = new Map(items.map((item) => [item.stem, item]));
  const childrenOf = new Map<string, Item[]>();
  for (const item of items) {
    const parent = item.fields.parent;
    if (parent !== undefined) childrenOf.set(parent, [...(childrenOf.get(parent) ?? []), item]);
  }

  const columns = Object.fromEntries(COLUMNS.map((column) => [column, [] as Card[]]));
  const board: Board = {
    columns: columns as Record<ColumnId, Card[]>,
    strip: [],
    labels: [],
    hidden: [],
    donePast: [],
  };

  for (const item of items) {
    const children = childrenOf.get(item.stem) ?? [];
    const parent = item.fields.parent === undefined ? undefined : byStem.get(item.fields.parent);
    const cell = place(item, children, parent, grid);
    if (cell === 'label') {
      board.labels.push(item.name);
    } else if (cell === 'hidden') {
      board.hidden.push(item.name);
    } else if ('reason' in cell) {
      board.strip.push({ name: item.name, reason: cell.reason });
    } else if (cell.column === 'done' && !withinDoneWindow(item.fields.done ?? item.fields.updated, today)) {
      board.donePast.push(item.name);
    } else {
      board.columns[cell.column].push(
        toCard(item, cell.queued === true, parent && { parent, siblings: childrenOf.get(parent.stem)! }),
      );
    }
  }
  return board;
}

function toCard(item: Item, queued: boolean, family: { parent: Item; siblings: Item[] } | undefined): Card {
  const { owner, priority = '', size = '' } = item.fields;
  const card: Card = { name: item.name, stem: item.stem, title: item.title, owner, priority, size, queued };
  if (family) {
    // m counts the children that are not Shelved; n the Done ones.
    const counted = family.siblings.filter((child) => child.fields.state !== 'Shelved');
    const doneCount = counted.filter((child) => child.fields.state === 'Done').length;
    card.label = { title: family.parent.title, done: doneCount, total: counted.length };
  }
  return card;
}

/** Every value on the page passes through here: titles and fields are written by seats. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export function columnTitles(ownerName: string): Record<ColumnId, string> {
  return {
    ideas: 'Ideas',
    owner: `Waiting on ${ownerName}`,
    building: 'Building',
    review: 'In review',
    hands: `Waiting on ${ownerName}'s hands`,
    done: 'Done',
  };
}

function renderCard(card: Card): string {
  const label = card.label
    ? `<p class="label">${escapeHtml(card.label.title)} · ${card.label.done} of ${card.label.total} done</p>`
    : '';
  const tags = [card.owner, card.priority, card.size].filter((tag) => tag !== undefined);
  const queued = card.queued ? ' <span class="queued">queued</span>' : '';
  return (
    `<article class="card">${label}<h3>${escapeHtml(card.title)}</h3>` +
    `<p class="tags"><span class="id">${escapeHtml(card.stem)}</span> ` +
    `${tags.map((tag) => `<span>${escapeHtml(tag)}</span>`).join(' ')}${queued}</p></article>`
  );
}

export function renderBoard(board: Board, ownerName: string): string {
  const titles = columnTitles(ownerName);
  const strip = board.strip.map((entry) => `<li>${escapeHtml(entry.name)}: ${escapeHtml(entry.reason)}</li>`).join('');
  const columns = COLUMNS.map((column) => {
    const cards = board.columns[column];
    const older = column === 'done' ? `<p class="older">${board.donePast.length} done earlier</p>` : '';
    return (
      `<section class="column"><h2>${escapeHtml(titles[column])} <span class="count">${cards.length}</span></h2>` +
      `${cards.map(renderCard).join('')}${older}</section>`
    );
  }).join('');
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>Workbench board</title><link rel="stylesheet" href="/board.css"></head><body>' +
    `<section class="strip"><h2>Doesn't fit <span class="count">${board.strip.length}</span></h2><ul>${strip}</ul></section>` +
    `<main class="board">${columns}</main></body></html>`
  );
}
