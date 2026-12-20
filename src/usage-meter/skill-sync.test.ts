/**
 * The add-usage-meter skill's resources are the canonical copies; src/usage-meter/ holds the applied
 * result. Fail as soon as the two drift apart, so an edit made on one side only can't be lost.
 */
import fs from 'fs';
import path from 'path';

import { describe, expect, it } from 'vitest';

const SKILL = path.join('.claude', 'skills', 'add-usage-meter', 'resources');
const FILES = [
  'meter.ts',
  'meter.test.ts',
  'main.ts',
  'usage-report.ts',
  'usage-report.test.ts',
  'usage-report-main.ts',
  'usage-report.fixture.jsonl',
  'skill-sync.test.ts',
];

describe('add-usage-meter skill copies', () => {
  it.each(FILES)('resources/%s matches src/usage-meter/%s', (file) => {
    expect(fs.readFileSync(path.join('src', 'usage-meter', file), 'utf-8')).toBe(
      fs.readFileSync(path.join(SKILL, file), 'utf-8'),
    );
  });
});
