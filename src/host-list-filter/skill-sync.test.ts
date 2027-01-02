/** The add-host-list-filter skill's resources/ is the canonical copy; this folder holds the applied result. */
import fs from 'fs';
import path from 'path';

import { expect, it } from 'vitest';

const RESOURCES = path.join('.claude', 'skills', 'add-host-list-filter', 'resources');
const APPLIED = path.join('src', 'host-list-filter');

it('holds the same files as the skill', () => {
  expect(fs.readdirSync(APPLIED)).toEqual(fs.readdirSync(RESOURCES));
  for (const file of fs.readdirSync(RESOURCES)) {
    expect(fs.readFileSync(path.join(APPLIED, file), 'utf8'), file).toBe(
      fs.readFileSync(path.join(RESOURCES, file), 'utf8'),
    );
  }
});
