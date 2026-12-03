/**
 * The add-architect skill's payload is the canonical copy; templates/engineering/architect and the
 * two architect tests in this folder hold the applied result. Install step 1 copies the payload over
 * the template, so an edit made on one side only is lost, or put back, on the next install. Fail as
 * soon as the two drift apart.
 */
import fs from 'fs';
import path from 'path';

import { describe, expect, it } from 'vitest';

const PAYLOAD = path.join('.claude', 'skills', 'add-architect', 'payload');
const TEMPLATE = path.join('templates', 'engineering', 'architect');
const TESTS = ['fork-architect-template.test.ts', 'fork-architect-skill-sync.test.ts'];

function filesUnder(root: string): string[] {
  return (fs.readdirSync(root, { recursive: true }) as string[])
    .filter((file) => fs.statSync(path.join(root, file)).isFile())
    .sort();
}

const templateFiles = filesUnder(TEMPLATE);

describe('add-architect skill copies', () => {
  it('the payload holds the same template files', () => {
    expect(filesUnder(path.join(PAYLOAD, TEMPLATE))).toEqual(templateFiles);
  });
  it.each(templateFiles)('payload %s matches the template', (file) => {
    expect(fs.readFileSync(path.join(PAYLOAD, TEMPLATE, file))).toEqual(fs.readFileSync(path.join(TEMPLATE, file)));
  });
  it.each(TESTS)('payload src/templates/%s matches the applied copy', (file) => {
    expect(fs.readFileSync(path.join(PAYLOAD, 'src', 'templates', file))).toEqual(
      fs.readFileSync(path.join('src', 'templates', file)),
    );
  });
});
