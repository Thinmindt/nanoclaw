/**
 * Every `:check` script in package.json is enforced by CI: either a `pnpm run`
 * step in ci.yml runs it, or a host test compares the same two files. The lists
 * below say which; the tests check each claim against the files themselves.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const root = path.join(__dirname, '..');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');

const RUN_BY_CI = ['format:check', 'skill-pins:check'];
const COVERED_BY: Record<string, string> = {
  'mailbox-model:check': 'src/mailbox/model.test.ts',
  'slash-command:check': 'src/slash-command.test.ts',
  'stdin-json:check': 'src/cli/stdin-json.test.ts',
};

describe('package.json :check scripts', () => {
  const scripts: Record<string, string> = JSON.parse(read('package.json')).scripts;

  it('are exactly the ones listed here', () => {
    const checks = Object.keys(scripts).filter((name) => name.endsWith(':check'));
    expect(checks.sort()).toEqual([...RUN_BY_CI, ...Object.keys(COVERED_BY)].sort());
  });

  it.each(RUN_BY_CI)("%s is a step of ci.yml's checks or skill-pins job", (name) => {
    const ci = parse(read('.github/workflows/ci.yml'));
    const runs = ['checks', 'skill-pins'].flatMap((job) =>
      ci.jobs[job].steps.map((step: { run?: string }) => step.run),
    );
    expect(runs).toContain(`pnpm run ${name}`);
  });

  it.each(Object.entries(COVERED_BY))('%s is covered by %s', (name, test) => {
    // The host suite picks the test up: it matches a glob of vitest.config.ts's include list.
    const include = read('vitest.config.ts').match(/include: \[([\s\S]*?)\]/)![1];
    const globs = [...include.matchAll(/^\s*'([^']+)',$/gm)].map((match) => match[1]);
    expect(globs.some((glob) => path.matchesGlob(test, glob))).toBe(true);
    // It names both files the script compares, found in the script or in the shell file it runs.
    // Quoted, since the source path is a substring of the runner copy's path.
    const command = scripts[name];
    const shellFile = command.match(/scripts\/\S+\.sh/)?.[0];
    const files = (shellFile ? read(shellFile) : command).match(/[\w./-]+\.ts\b/g);
    expect(files, name).toHaveLength(2);
    const source = read(test);
    for (const file of files!) expect(source, file).toContain(`'${file}'`);
  });
});
