/**
 * CI runs code from pull requests, so its token stays read-only in the file
 * itself rather than relying on the repository's default token setting.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

type Permissions = Record<string, string> | 'read-all' | 'write-all' | undefined;

interface Step {
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
}

const workflow = parse(readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')) as {
  permissions?: Permissions;
  jobs: Record<string, { permissions?: Permissions; needs?: string[]; steps: Step[] }>;
};

describe('CI workflow token', () => {
  it('sets a read-only default for the whole workflow', () => {
    expect(workflow.permissions).toEqual({ contents: 'read' });
  });

  it.each(Object.keys(workflow.jobs))('gives job %s no write scope', (name) => {
    const effective = workflow.jobs[name].permissions ?? workflow.permissions;
    expect(effective).toBeDefined();
    expect(effective).not.toBe('write-all');
    expect(Object.values(effective as Record<string, string>)).not.toContain('write');
  });
});

describe('the gates', () => {
  it.each(['ci', 'gate'])('%s waits for every other job and tests its result', (gate) => {
    const others = Object.keys(workflow.jobs).filter((name) => name !== gate && name !== 'gate');
    expect(workflow.jobs[gate].needs?.toSorted()).toEqual(others.toSorted());
    for (const name of others) expect(workflow.jobs[gate].steps[0].run).toContain(`needs.${name}.result }}" = success`);
  });
});

describe('the skill check', () => {
  const { steps } = workflow.jobs['skill-carried'];
  const check = steps.at(-1)!;

  it('has full history, and upstream\'s main before it runs', () => {
    expect(steps[0].with).toEqual({ 'fetch-depth': 0 });
    expect(steps.at(-2)!.run).toMatch(/^git fetch .*\+main:refs\/remotes\/upstream\/main$/);
  });

  it('judges the description of a pull request, and none on a push', () => {
    expect(check.env?.PR).toBe('${{ github.event.pull_request.number }}');
    const temp = mkdtempSync(join(tmpdir(), 'ci-workflow-'));
    const run = (PR: string) =>
      execFileSync('bash', ['-ec', `gh() { echo "gh $*"; }; pnpm() { echo "pnpm $*"; }\n${check.run}`], {
        env: { ...process.env, PR, RUNNER_TEMP: temp, GITHUB_REPOSITORY: 'o/r' },
        encoding: 'utf8',
      });
    const command = 'pnpm exec tsx scripts/skill-carried.ts --base HEAD^1';
    expect(run('')).toBe(`${command}\n`);
    expect(run('7')).toBe(`${command} --form ${temp}/body.md\n`);
    expect(readFileSync(join(temp, 'body.md'), 'utf8')).toBe('gh api repos/o/r/pulls/7 --jq .body\n');
    rmSync(temp, { recursive: true });
  });
});
