/**
 * The driver's failure report: the verdict names the step, and the report runs to its end
 * however it was reached. The commit comes from a local repository, so nothing here goes
 * over the network, and both failures come before the driver starts its stub model.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const git = (...args: string[]) =>
  spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], {
    encoding: 'utf8',
  }).stdout.trim();

/** Runs the driver on `commit` from a local repository; returns its output and verdict file. */
function drive(commitIn: (remote: string) => string) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-copy-'));
  const remote = path.join(work, 'remote.git');
  git('init', '-q', '--bare', remote);
  const commit = commitIn(remote);
  // A docker that does nothing: the failure report must not reach this machine's daemon.
  const bin = path.join(work, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'docker'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

  const result = spawnSync('bash', [fileURLToPath(new URL('driver.sh', import.meta.url)), commit], {
    cwd: work,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      GITHUB_REPOSITORY: 'owner/repo',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.file://${remote}.insteadOf`,
      GIT_CONFIG_VALUE_0: 'https://github.com/owner/repo',
    },
  });
  return { ...result, verdict: fs.readFileSync(path.join(work, 'verdict'), 'utf8') };
}

describe('driver failure report', () => {
  it('names the step when a command outside a timed step fails', () => {
    const result = drive(() => '0'.repeat(40));
    const verdict = /^VERDICT: fail at clone: .*git -C .* fetch .* exited 128$/m;
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(verdict);
    expect(result.verdict).toMatch(verdict);
    expect(result.stdout).toContain('--- containers');
  });

  it('names the timed step that failed', () => {
    const result = drive((remote) => {
      const repo = path.join(path.dirname(remote), 'repo');
      git('init', '-q', repo);
      fs.writeFileSync(path.join(repo, 'package.json'), '{');
      git('-C', repo, 'add', 'package.json');
      git('-C', repo, 'commit', '-q', '-m', 'a package.json no install can read');
      git('-C', repo, 'push', '-q', remote, 'HEAD:refs/heads/main');
      return git('-C', repo, 'rev-parse', 'HEAD');
    });
    const verdict = /^VERDICT: fail at install: pnpm install --frozen-lockfile exited \d+$/m;
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(verdict);
    expect(result.verdict).toMatch(verdict);
    expect(result.stdout).toContain('--- containers');
  });
});
