/**
 * deploy.sh, with systemctl, journalctl and sleep stubbed: it passes only when
 * the restarted board logs main's commit.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

let bin: string;
let script: string;
let main: string;
beforeAll(() => {
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'board-deploy-'));
  // A one-commit repository with a main branch, laid out as the checkout is, holding a copy of the script.
  const repo = path.join(bin, 'repo');
  script = path.join(repo, 'tools', 'workbench-board', 'deploy.sh');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.copyFileSync(path.join(import.meta.dirname, 'deploy.sh'), script);
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], {
      encoding: 'utf8',
    }).trim();
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-q', '-m', 'one');
  main = git('rev-parse', 'main');
  fs.writeFileSync(path.join(bin, 'systemctl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'journalctl'), '#!/bin/sh\nprintf "%s\\n" "$LOGGED"\n', { mode: 0o755 });
});
afterAll(() => fs.rmSync(bin, { recursive: true, force: true }));

function deploy(logged: string) {
  return spawnSync('bash', [script], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, LOGGED: logged },
    encoding: 'utf8',
  });
}

describe('deploy.sh', () => {
  it("passes when the restarted board logs main's commit", () => {
    const result = deploy(`workbench-board: listening on 127.0.0.1:8792 for h:1, commit ${main}`);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  it('fails when it logs another commit, or none', () => {
    for (const logged of [`workbench-board: listening on 127.0.0.1:8792 for h:1, commit ${'0'.repeat(40)}`, '']) {
      const result = deploy(logged);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(`main is ${main}`);
    }
  });
});
