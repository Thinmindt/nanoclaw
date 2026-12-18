import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { type Board, GRID, type Grid, type ItemFile, placeItems, renderBoard } from './board.js';

const today = new Date('2026-12-17T12:00:00Z');

function item(name: string, fields: Record<string, string>, title = `Title of ${name}`): ItemFile {
  const frontmatter = Object.entries(fields).map(([key, value]) => `${key}: ${value}`);
  return { name: `${name}.md`, text: ['---', ...frontmatter, '---', '', `# ${title}`, '', 'Body.'].join('\n') };
}

// An empty `done:` parses as null, which the board reads as absent.
const base = { priority: 'P2', size: 'S', updated: '2026-12-17', done: '' };

// The grid's seven state groups, each with the state its fixture uses.
const groups = {
  gap: 'Gap',
  early: 'Refining',
  todo: 'ToDo',
  progress: 'In progress',
  review: 'In review',
  done: 'Done',
  shelved: 'Shelved',
} as const;
type Group = keyof typeof groups;

// The criterion's table, written out independently of GRID: what each row does in each group.
const table: Record<string, Record<Group, string>> = {
  parent: {
    gap: 'label',
    early: 'label',
    todo: 'label',
    progress: 'label',
    review: 'label',
    done: 'hidden',
    shelved: 'hidden',
  },
  lone: {
    gap: 'ideas',
    early: 'strip',
    todo: 'strip',
    progress: 'strip',
    review: 'strip',
    done: 'done',
    shelved: 'hidden',
  },
  spec: {
    gap: 'strip',
    early: 'owner',
    todo: 'owner',
    progress: 'owner',
    review: 'owner',
    done: 'done',
    shelved: 'hidden',
  },
  info: {
    gap: 'strip',
    early: 'owner',
    todo: 'owner',
    progress: 'owner',
    review: 'owner',
    done: 'done',
    shelved: 'hidden',
  },
  build: {
    gap: 'strip',
    early: 'ideas',
    todo: 'building queued',
    progress: 'building',
    review: 'review',
    done: 'done',
    shelved: 'hidden',
  },
  'owner-step': {
    gap: 'strip',
    early: 'hands',
    todo: 'hands',
    progress: 'hands',
    review: 'hands',
    done: 'done',
    shelved: 'hidden',
  },
};

const files: ItemFile[] = [];
const expected: Record<string, string> = {};
function add(file: ItemFile, outcome: string): void {
  files.push(file);
  expected[file.name] = outcome;
}

// One fixture per cell. Each kind-row item is a child of the parent in its own group, so every parent has children.
for (const [group, state] of Object.entries(groups) as [Group, string][]) {
  add(item(`parent-${group}`, { ...base, state }), table.parent[group]);
  add(item(`lone-${group}`, { ...base, state }), table.lone[group]);
  for (const kind of ['spec', 'info', 'build', 'owner-step']) {
    add(
      item(`${kind}-${group}`, { ...base, state, kind, owner: 'operator', parent: `parent-${group}` }),
      table[kind][group],
    );
  }
}

// Done past the window, by `done:` when there is one and by `updated` when there is not.
add(item('done-on-window-edge', { ...base, state: 'Done', updated: '2026-10-01', done: '2026-12-03' }), 'done');
add(item('done-before-window', { ...base, state: 'Done', updated: '2026-12-17', done: '2026-12-02' }), 'donePast');
add(item('done-updated-long-ago', { ...base, state: 'Done', updated: '2026-11-01' }), 'donePast');

// The strip's cases.
// A name every object carries, so a lookup by state alone would find something.
add(item('unknown-state', { ...base, state: 'constructor' }), 'strip');
add(item('unknown-kind', { ...base, state: 'ToDo', kind: 'chore' }), 'strip');
// Every other field is a plain string, so only the list keeps this item off the board.
add(item('not-a-plain-string', { ...base, state: 'ToDo', kind: 'build', updated: '[2026-12-17]' }), 'strip');
add(item('missing-state', { ...base }), 'strip');
add(item('missing-priority', { state: 'Gap', size: 'S', updated: '2026-12-17' }), 'strip');
add(item('missing-size', { state: 'Gap', priority: 'P2', updated: '2026-12-17' }), 'strip');
add(item('top', { ...base, state: 'Agreed' }), 'label');
add(item('middle', { ...base, state: 'Agreed', parent: 'top' }), 'label');
add(item('grandchild', { ...base, state: 'ToDo', kind: 'build', parent: 'middle' }), 'strip');
add(item('orphan', { ...base, state: 'ToDo', kind: 'build', parent: 'no-such-item' }), 'strip');
add(item('kind-and-children', { ...base, state: 'ToDo', kind: 'spec' }), 'strip');
add(item('child-of-kind', { ...base, state: 'In progress', kind: 'build', parent: 'kind-and-children' }), 'building');
// Lines that would read as fields, but with no `---` block around them.
add({ name: 'no-frontmatter.md', text: '# Just a heading\nstate: Gap\npriority: P2\nsize: S\nend' }, 'strip');
add({ name: 'empty-frontmatter.md', text: '---\n---\n# Empty\n' }, 'strip');
add({ name: 'bad-yaml.md', text: '---\nstate: [ToDo\n---\n# Bad\n' }, 'strip');
// A child whose parent's own fields don't read, so the parent's parent is unknown.
// faulty-parent's `parent:` is never read, so faulty-top has no child the board can see: a lone Agreed item.
add(item('faulty-top', { ...base, state: 'Agreed' }), 'strip');
add(item('faulty-parent', { ...base, state: 'Agreed', kind: '[spec]', parent: 'faulty-top' }), 'strip');
add(item('child-of-faulty', { ...base, state: 'In progress', kind: 'build', parent: 'faulty-parent' }), 'strip');
// Line endings written from Windows.
add({ name: 'crlf.md', text: '---\r\nstate: Gap\r\npriority: P2\r\nsize: S\r\n---\r\n# Crlf\r\n' }, 'ideas');

const family = [
  item('idea', { ...base, state: 'Agreed' }, 'The idea'),
  item('idea-spec', { ...base, state: 'Done', kind: 'spec', parent: 'idea' }),
  item('idea-build', { ...base, state: 'In progress', kind: 'build', owner: 'operator', parent: 'idea' }),
  item('idea-dropped', { ...base, state: 'Shelved', kind: 'owner-step', parent: 'idea' }),
];

/** Each file's place on the board, as `expected` names it. */
function outcomes(board: Board): Record<string, string> {
  const placed: Record<string, string> = {};
  for (const [column, cards] of Object.entries(board.columns)) {
    for (const card of cards) placed[card.name] = card.queued ? `${column} queued` : column;
  }
  for (const entry of board.strip) placed[entry.name] = 'strip';
  for (const name of board.labels) placed[name] = 'label';
  for (const name of board.hidden) placed[name] = 'hidden';
  for (const name of board.donePast) placed[name] = 'donePast';
  return placed;
}

describe('placeItems', () => {
  it('places one fixture per grid cell and each strip case as the criterion table says', () => {
    expect(outcomes(placeItems(files, today))).toEqual(expected);
  });

  it('counts every file exactly once, and the counts add up to the file count', () => {
    const board = placeItems(files, today);
    const names = [
      ...Object.values(board.columns).flatMap((cards) => cards.map((card) => card.name)),
      ...board.labels,
      ...board.hidden,
      ...board.donePast,
      ...board.strip.map((entry) => entry.name),
    ];
    expect(names.length).toBe(files.length);
    expect(new Set(names)).toEqual(new Set(files.map((file) => file.name)));
  });

  it('control: pointing one cell at another column fails the placement check', () => {
    const moved: Grid = {
      ...GRID,
      kinds: { ...GRID.kinds, spec: { ...GRID.kinds.spec, ToDo: { column: 'building' } } },
    };
    const placed = outcomes(placeItems(files, today, moved));
    expect(placed['spec-todo.md']).toBe('building');
    expect(placed).not.toEqual(expected);
  });

  it("control: deleting a cell sends that cell's item to the strip", () => {
    const { ToDo: _deleted, ...rest } = GRID.kinds.build;
    const deleted: Grid = { ...GRID, kinds: { ...GRID.kinds, build: rest } };
    expect(outcomes(placeItems(files, today, deleted))['build-todo.md']).toBe('strip');
  });

  it("labels a child's card with its parent's title and n of m done, Shelved children out of m", () => {
    const [card] = placeItems(family, today).columns.building;
    expect(card.label).toEqual({ title: 'The idea', done: 1, total: 2 });
  });

  it("shows the title from the first '# ' line, the owner tag, priority and size", () => {
    const text =
      '---\nstate: ToDo\nkind: spec\nowner: operator\npriority: P1\nsize: M\n---\n\n# The real title\n\n# Not this\n';
    const [card] = placeItems([{ name: 'x-1.md', text }], today).columns.owner;
    expect(card).toMatchObject({ title: 'The real title', owner: 'operator', priority: 'P1', size: 'M' });
  });

  it('titles a card with no heading by its file name', () => {
    const [card] = placeItems([{ name: 'x-2.md', text: '---\nstate: Gap\npriority: P3\nsize: S\n---\n' }], today)
      .columns.ideas;
    expect(card.title).toBe('x-2');
  });
});

describe('renderBoard', () => {
  /** The rendered card of the item file `stem`. */
  const cardOf = (page: string, stem: string) =>
    page.match(new RegExp(`<article class="card">(?:(?!</article>).)*${stem}(?:(?!</article>).)*</article>`))?.[0];

  it('shows six columns in order, the two waiting columns named for the owner', () => {
    const page = renderBoard(placeItems([], today), 'the owner');
    const headings = [...page.matchAll(/<section class="column"><h2>(.*?) <span/g)].map((match) => match[1]);
    expect(headings).toEqual([
      'Ideas',
      'Waiting on the owner',
      'Building',
      'In review',
      'Waiting on the owner&#39;s hands',
      'Done',
    ]);
  });

  it("shows a child's card with its parent's label, the owner tag, priority and size", () => {
    const card = cardOf(renderBoard(placeItems(family, today), 'the owner'), 'idea-build');
    expect(card).toContain('<p class="label">The idea · 1 of 2 done</p>');
    expect(card).toContain('<span>operator</span> <span>P2</span> <span>S</span>');
  });

  it('marks a queued build, and counts the Done items past the window', () => {
    const page = renderBoard(placeItems(files, today), 'the owner');
    expect(cardOf(page, 'build-todo')).toContain('<span class="queued">queued</span>');
    expect(page).toContain('<p class="older">2 done earlier</p>');
  });

  it('escapes every value written by a seat', () => {
    const hostile = [
      item('script', { ...base, state: 'Gap' }, '<script>alert(1)</script>'),
      item('onerror', { ...base, state: 'Gap', owner: '"<b>"' }, '<img src=x onerror=alert(1)>'),
      { name: '<i>odd</i>.md', text: 'no frontmatter' },
      // A parent's title reaches the page as its children's label, a file name as the card's id.
      item('hostile-parent', { ...base, state: 'Agreed' }, '<svg onload=alert(1)>'),
      item('<u>kid</u>', { ...base, state: 'In progress', kind: 'build', parent: 'hostile-parent' }),
    ];
    const page = renderBoard(placeItems(hostile, today), 'the owner');
    expect(page).not.toMatch(/<script|<img|<b>|<i>|<svg|<u>/);
    expect(page).toContain('&#60;script&#62;alert(1)&#60;/script&#62;');
    expect(page).toContain('&#60;img src=x onerror=alert(1)&#62;');
  });
});

describe('yaml, on the values the board relies on', () => {
  it('reads a date, an empty value and a two-word state as the board expects', () => {
    expect(parse('updated: 2026-12-17\nthread:\nstate: In review\n')).toEqual({
      updated: '2026-12-17',
      thread: null,
      state: 'In review',
    });
  });
});
