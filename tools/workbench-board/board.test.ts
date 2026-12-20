import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { readItem } from './board.js';

describe('readItem', () => {
  it("reads the state and the first '# ' line as the title, from Windows line endings too", () => {
    const text = '---\r\nstate: In review\r\npriority: P1\r\n---\r\n\r\n# The real title\r\n\r\n# Not this\r\n';
    expect(readItem(text, 'x-1')).toEqual({ state: 'In review', title: 'The real title' });
  });

  it('titles an item with no heading by its id', () => {
    expect(readItem('---\nstate: Gap\n---\n', 'x-2')).toEqual({ state: 'Gap', title: 'x-2' });
  });

  it('says why a file is not an item', () => {
    expect(readItem('# Just a heading\nstate: Gap\n', 'x-3')).toEqual({ fault: 'it has no frontmatter' });
    expect(readItem('---\nstate: [ToDo\n---\n', 'x-4')).toEqual({ fault: 'its frontmatter is not valid YAML' });
    // A name every object carries, so a lookup by name alone would find something.
    for (const text of ['---\nstate: constructor\n---\n', '---\n---\n', '---\n- state\n---\n']) {
      expect(readItem(text, 'x-5'), text).toEqual({ fault: 'its state is not one of the workbench states' });
    }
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
