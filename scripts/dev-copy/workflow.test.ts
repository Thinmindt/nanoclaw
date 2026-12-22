/**
 * The dev-copy check runs a commit nobody has reviewed, so its workflow file holds the
 * fences (docs/dev-copy.md): a read-only token and no secret, no cache another job could
 * read, no token left in the checkout, and a commit input refused before any shell sees it.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

type Step = { uses?: string; run?: string; shell?: string; with?: Record<string, unknown> };

const text = readFileSync(new URL('../../.github/workflows/dev-copy.yml', import.meta.url), 'utf8');
const workflow = parse(text) as {
  permissions: unknown;
  jobs: Record<string, { permissions?: unknown; steps: Step[] }>;
};
const job = workflow.jobs.check;

describe('dev-copy workflow', () => {
  it('gives the job a read-only token and no secret', () => {
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(Object.keys(workflow.jobs)).toEqual(['check']);
    expect(job.permissions).toBeUndefined();
    expect(text).not.toContain('secrets.');
  });

  it('saves no cache and leaves no token in the checkout', () => {
    for (const step of job.steps) {
      expect(step.uses ?? '').not.toContain('cache');
      expect(Object.keys(step.with ?? {})).not.toContain('cache');
    }
    const setupNode = job.steps.filter((step) => step.uses?.startsWith('actions/setup-node@'));
    expect(setupNode.map((step) => step.with?.['package-manager-cache'])).toEqual([false]);
    const checkouts = job.steps.filter((step) => step.uses?.startsWith('actions/checkout@'));
    expect(checkouts.map((step) => step.with?.['persist-credentials'])).toEqual([false]);
  });

  it('refuses anything but a full commit id first, in node', () => {
    const [first] = job.steps;
    expect(first.shell).toBe('node {0}');
    const refused = (commit: string) =>
      spawnSync(process.execPath, ['-e', first.run!], { env: { COMMIT: commit } }).status;
    expect(refused('0123456789abcdef0123456789abcdef01234567')).toBe(0);
    for (const commit of ['main', '0123456', '0123456789ABCDEF0123456789ABCDEF01234567', '$(id)', '']) {
      expect([commit, refused(commit)]).toEqual([commit, 1]);
    }
  });
});
