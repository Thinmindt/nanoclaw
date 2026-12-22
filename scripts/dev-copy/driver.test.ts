/**
 * The driver's failure line names the step also when the command that failed is not one of
 * its timed steps: here the clone, against a local repository that lacks the commit.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, it } from 'vitest';

it('names the step when a command outside a timed step fails', () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-copy-'));
  const remote = path.join(work, 'remote.git');
  spawnSync('git', ['init', '-q', '--bare', remote]);
  // A docker that does nothing: the failure report must not reach this machine's daemon.
  const bin = path.join(work, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'docker'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

  const result = spawnSync('bash', [fileURLToPath(new URL('driver.sh', import.meta.url)), '0'.repeat(40)], {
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

  const verdict = /^VERDICT: fail at clone: .*git -C .* fetch .* exited 128$/m;
  expect(result.status).toBe(1);
  expect(result.stdout).toMatch(verdict);
  expect(fs.readFileSync(path.join(work, 'verdict'), 'utf8')).toMatch(verdict);
});
